"""Tasks over HTTP (server/routers/tasks.py).

`GET /api/tasks` is the List page: every task, newest first, each carrying its
three newest messages. `GET /api/tasks/pulse` is the global sidebar's compact
projection. `GET /api/tasks/{key}/messages` is Show more.
`POST /api/tasks/read` marks one message read.

The rules under test are the ones that make a task and a session the same
thing: a scheduled message that fired is the transcript prompt it became (one
message, not two), a task with no session yet is still a row, and the title is
the one Claude Code already writes into the transcript.

Nothing here reads the real ~/.claude — every path is under tmp_path.
"""
import json
import os
import time
from datetime import datetime, timezone

import pytest
from fastapi.testclient import TestClient

from fused_render import schedule, tasks_store, tasks_watch
from fused_render.server import create_app
from fused_render.server.routers import claude_sessions as sessions_mod
from fused_render.server.routers import tasks as tasks_mod
from fused_render.shell import prefs as prefs_mod
from tests import _machinery_records as records


@pytest.fixture(autouse=True)
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))


@pytest.fixture(autouse=True)
def projects_dir(tmp_path, monkeypatch):
    d = tmp_path / "claude-projects"
    d.mkdir()
    monkeypatch.setattr(tasks_store, "PROJECTS_DIR", str(d))
    # The sessions router keeps its own copy of the same constant (deliberate
    # local duplication, see its docstring) and `/api/tasks/erase` walks the
    # tree through that one — both have to point at the tmp dir or an erase
    # test would glob the real ~/.claude.
    monkeypatch.setattr(sessions_mod, "PROJECTS_DIR", str(d))
    return d


@pytest.fixture(autouse=True)
def state_dir(tmp_path, monkeypatch):
    d = tmp_path / "state" / "claude-sessions"
    d.mkdir(parents=True)
    # Both modules keep their state in the SAME global directory — task numbers
    # and read marks next to the triage the sessions router writes.
    monkeypatch.setattr(tasks_store, "STATE_DIR", str(d))
    monkeypatch.setattr(sessions_mod, "STATE_DIR", str(d))
    return d


@pytest.fixture(autouse=True)
def _clear_caches():
    tasks_mod.reset_cache()
    yield
    tasks_mod.reset_cache()


@pytest.fixture(autouse=True)
def no_real_wake(monkeypatch):
    from fused_render import schedule_wake
    monkeypatch.setattr(schedule_wake, "sync", lambda due: None)


@pytest.fixture()
def client(tmp_path):
    return TestClient(create_app(start_dir=str(tmp_path)))


# ------------------------------------------------------------------ fixtures


def _user(text, ts, uuid=None, entrypoint=None):
    record = {"type": "user", "timestamp": ts,
              "message": {"role": "user",
                          "content": [{"type": "text", "text": text}]}}
    if uuid is not None:
        record["uuid"] = uuid
    if entrypoint is not None:
        record["entrypoint"] = entrypoint
    return record


def _assistant(text, ts):
    return {"type": "assistant", "timestamp": ts,
            "message": {"role": "assistant",
                        "content": [{"type": "text", "text": text}]}}


def _api_error(text, ts, status=None):
    """The row Claude Code writes when the API CALL failed — Wi-Fi off, a usage
    limit, a 429. The flag is the whole signal: `apiErrorStatus` is often
    absent, and ordinary assistant rows carry the flag as `false`."""
    record = _assistant(text, ts)
    record["isApiErrorMessage"] = True
    if status is not None:
        record["apiErrorStatus"] = status
    return record


def _ai_title(title, session_id="s"):
    return {"type": "ai-title", "aiTitle": title, "sessionId": session_id}


# The rows Claude Code 2.1.x appends as it exits, which re-create a transcript
# an erase has just removed. Not one of them carries a `timestamp`, and not one
# of them is a `user` row — which is the whole reason the revival rule reads
# messages and not mtimes.
_EXIT_ROWS = [
    {"type": "last-prompt", "prompt": "hi r1"},
    {"type": "ai-title", "aiTitle": "", "sessionId": "sess-a"},
    {"type": "mode", "mode": "default"},
    {"type": "permission-mode", "permissionMode": "acceptEdits"},
    {"type": "atis-latch", "latched": False},
    {"type": "cost-state", "totalCostUsd": 0.01},
]


def _later(seconds=60):
    """An ISO stamp `seconds` from now — later than any tombstone a test in
    this file can have written."""
    return datetime.fromtimestamp(
        time.time() + seconds, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _write_transcript(projects_dir, session_id, cwd, records, encoded=None):
    d = projects_dir / (encoded or "-encoded-" + session_id)
    d.mkdir(parents=True, exist_ok=True)
    path = d / f"{session_id}.jsonl"
    lines = []
    for i, record in enumerate(records):
        record = dict(record)
        record.setdefault("cwd", cwd)
        record.setdefault("sessionId", session_id)
        record.setdefault("uuid", f"{session_id}-{i}")
        lines.append(json.dumps(record))
    path.write_text("\n".join(lines) + "\n")
    return path


def _entry(entry_id, message, due, **fields):
    entry = {"id": entry_id, "target": "/tmp", "message": message, "due": due,
             "session_id": "", "permission_mode": "auto",
             "state": schedule.PENDING, "repeats": "", "rule": None,
             "created": due, "fired": "", "run_id": "", "error": "",
             "turn": "", "claude_session_id": ""}
    entry.update(fields)
    return entry


def _seed_schedule(entries):
    schedule._write(entries)


def _already_using(state_dir):
    """A read store that has already been through its day-one baseline, so
    anything a test writes afterwards counts as genuinely new. Without this
    every message would be below the baseline and therefore read."""
    (state_dir / "read.json").write_text(
        json.dumps({tasks_store.INIT_KEY: 0.0}))


def _tasks(client):
    r = client.get("/api/tasks")
    assert r.status_code == 200, r.text
    return r.json()["tasks"]


def _by_key(client):
    return {t["key"]: t for t in _tasks(client)}


def _pulse(client):
    r = client.get("/api/tasks/pulse")
    assert r.status_code == 200, r.text
    return r.json()["tasks"]


T9 = "2026-08-16T09:00:00Z"
T10 = "2026-08-16T10:00:00Z"
T11 = "2026-08-16T11:00:00Z"
T12 = "2026-08-16T12:00:00Z"


# ------------------------------------------------------------- the plain case


def test_a_chat_session_is_a_task(client, projects_dir, state_dir):
    """No schedule anywhere near it. A session the user typed into is a task —
    the Tasks page absorbs the Inbox, so it lists every session, not just the
    scheduled ones."""
    _already_using(state_dir)
    _write_transcript(projects_dir, "sess-a", "/home/me/proj", [
        _user("pull today's news", T9),
        _assistant("done", T10),
        _ai_title("Pull today's news"),
    ])

    tasks = _tasks(client)
    assert len(tasks) == 1
    task = tasks[0]
    assert task["key"] == "sess-a"
    assert task["session_id"] == "sess-a"
    assert task["task_id"] == "TASK-001"
    assert task["project"] == "/home/me/proj"
    assert task["target"] == "/home/me/proj"
    assert task["title"] == "Pull today's news"
    assert task["title_source"] == "ai"
    assert task["description"] == ""
    assert task["status"] == "done"
    assert task["failed"] is False
    assert task["live"] is False
    assert task["message_count"] == 1
    assert [m["message_id"] for m in task["messages"]] == ["MSG-001"]
    message = task["messages"][0]
    assert message["kind"] == "chat"
    assert message["body"] == "pull today's news"
    assert message["entry_id"] == ""
    assert message["anchor"] == "sess-a-0", "the record uuid, for scroll-to"
    assert message["unread"] is True


def test_an_app_folder_task_names_its_entry_page(client, projects_dir, state_dir,
                                                  tmp_path, monkeypatch):
    """`entry` is the page a FOLDER target opens as (Akshil, 2026-10-06: a task's
    door opens the app, not the listing): the fused-app marker page first, a
    plain index.html next, "" for a folder with neither or a file target."""
    _already_using(state_dir)
    marked = tmp_path / "marked"
    marked.mkdir()
    (marked / "zz.html").write_text("<meta name=\"fused-app\">", encoding="utf-8")
    (marked / "index.html").write_text("<p>plain</p>", encoding="utf-8")
    plain = tmp_path / "plain"
    plain.mkdir()
    (plain / "index.html").write_text("<p>plain</p>", encoding="utf-8")
    bare = tmp_path / "bare"
    bare.mkdir()
    for sess, folder in (("s-marked", marked), ("s-plain", plain), ("s-bare", bare)):
        _write_transcript(projects_dir, sess, str(folder), [
            _user("go", T9), _assistant("done", T10),
        ])

    by_key = {t["key"]: t for t in _tasks(client)}
    canon = tasks_mod.canonical_fs_path
    assert by_key["s-marked"]["entry"] == canon(str(marked / "zz.html"))
    assert by_key["s-plain"]["entry"] == canon(str(plain / "index.html"))
    assert by_key["s-bare"]["entry"] == ""
    # A file target is already a page: nothing to resolve.
    assert tasks_mod._task_entry(str(plain / "index.html")) == ""
    # …and the memo follows the folder's mtime: a page appearing later is seen.
    (bare / "index.html").write_text("<p>late</p>", encoding="utf-8")
    import os as _os
    _os.utime(bare, (1, 1))
    assert tasks_mod._task_entry(str(bare)) == str(bare / "index.html")


# --------------------------------------------------------------- entrypoint


def test_a_cli_session_carries_its_entrypoint_on_the_row_and_the_pulse(
        client, projects_dir, state_dir):
    """"cli" (interactive terminal) — read off the transcript's own first
    `type: "user"` record, the same one `cwd`/the first prompt come from.
    Present on BOTH `/api/tasks` and `/api/tasks/pulse`, since the pulse is a
    `Pick` of the task row and the notification hook (task-status-notify.ts)
    reads it off the pulse, not `/api/tasks`."""
    _already_using(state_dir)
    _write_transcript(projects_dir, "sess-cli", "/home/me/proj", [
        _user("pull today's news", T9, entrypoint="cli"),
        _assistant("done", T10),
    ])

    assert _tasks(client)[0]["entrypoint"] == "cli"
    assert _pulse(client)[0]["entrypoint"] == "cli"


def test_an_sdk_cli_session_carries_its_entrypoint(client, projects_dir, state_dir):
    """"sdk-cli" — what claude_agent/agent.py's headless spawn writes. A
    proxy for "started by our own template", not proof (an unrelated
    SDK-driven session can also report this) — see task-status-notify.ts."""
    _already_using(state_dir)
    _write_transcript(projects_dir, "sess-sdk", "/home/me/proj", [
        _user("pull today's news", T9, entrypoint="sdk-cli"),
        _assistant("done", T10),
    ])

    assert _tasks(client)[0]["entrypoint"] == "sdk-cli"
    assert _pulse(client)[0]["entrypoint"] == "sdk-cli"


def test_a_transcript_with_no_entrypoint_leaves_the_row_field_absent(
        client, projects_dir, state_dir):
    """An older transcript, predating the field, must never be defaulted to a
    made-up value — the notification gate downstream treats "unknown" as
    "not cli" and must be able to tell the two apart from an explicit "cli"."""
    _already_using(state_dir)
    _write_transcript(projects_dir, "sess-none", "/home/me/proj", [
        _user("pull today's news", T9),
        _assistant("done", T10),
    ])

    assert _tasks(client)[0]["entrypoint"] is None
    assert _pulse(client)[0]["entrypoint"] is None


def _pane_block(file_path):
    from urllib.parse import quote
    return ("<live-app-state>\nA snapshot of the preview the user is looking "
            "at in the left pane.\n"
            + json.dumps({"title": "t",
                          "url": "/render?path=" + quote(file_path, safe=""),
                          "dom_path": "/tmp/dom.json"})
            + "\n</live-app-state>\n")


def test_a_chat_opened_on_a_file_targets_that_file(
        client, projects_dir, state_dir, tmp_path):
    """The transcript's cwd is always a folder, but the pane's own
    `<live-app-state>` block names the FILE the chat was opened on — and that
    file, while it exists, is where opening the task should land."""
    _already_using(state_dir)
    proj = tmp_path / "wave"
    proj.mkdir()
    file = proj / "index.html"
    file.write_text("<html></html>")
    _write_transcript(projects_dir, "sess-a", str(proj), [
        _user(_pane_block(str(file)) + "make the wave faster", T9),
        _assistant("done", T10),
    ])

    task = _tasks(client)[0]
    # The API canonicalizes project/target (tasks.py: canonical_fs_path).
    assert task["target"] == tasks_mod.canonical_fs_path(str(file))
    assert task["project"] == tasks_mod.canonical_fs_path(str(proj))
    assert task["messages"][0]["body"] == "make the wave faster"


def test_a_paneless_chat_file_marker_targets_the_node_file(
        client, projects_dir, state_dir, tmp_path):
    """The workspace panel's chat has no pane: its first message carries only
    the file marker (frontend appState `fileOnlyBlock`, same text), and a chat
    opened there on a canvas node's file is filed on that file, not on the
    canvas folder (Akshil, 2026-11-29)."""
    _already_using(state_dir)
    proj = tmp_path / "canvas"
    proj.mkdir()
    file = proj / "summarize.py"
    file.write_text("@fused.udf\ndef udf():\n    pass\n")
    marker = ("<live-app-state>\nThe user opened this chat on `entry`. No preview "
              "of it is on screen.\n" + json.dumps({"entry": str(file)})
              + "\n</live-app-state>\n\n")
    _write_transcript(projects_dir, "sess-a", str(proj), [
        _user(marker + "fix this node", T9),
        _assistant("done", T10),
    ])

    task = _tasks(client)[0]
    assert task["target"] == tasks_mod.canonical_fs_path(str(file))
    assert task["messages"][0]["body"] == "fix this node"


def test_a_pane_file_that_is_gone_falls_back_to_the_folder(
        client, projects_dir, state_dir, tmp_path):
    _already_using(state_dir)
    proj = tmp_path / "wave"
    proj.mkdir()
    _write_transcript(projects_dir, "sess-a", str(proj), [
        _user(_pane_block(str(proj / "deleted.html")) + "hello", T9),
        _assistant("done", T10),
    ])

    task = _tasks(client)[0]
    assert task["target"] == tasks_mod.canonical_fs_path(str(proj))
    assert task["project"] == tasks_mod.canonical_fs_path(str(proj))


def test_a_scheduled_entry_target_beats_the_pane_file(
        client, projects_dir, state_dir, tmp_path):
    """A scheduled entry's target is the thing the job was pointed at; the
    pane file only speaks for chats that have no entry of their own."""
    _already_using(state_dir)
    proj = tmp_path / "wave"
    proj.mkdir()
    file = proj / "index.html"
    file.write_text("<html></html>")
    # The entry's file EXISTS: a gone one falls back to its folder (below).
    (proj / "report.py").write_text("print(1)\n")
    _seed_schedule([_entry("e1", "run the report", T9,
                           target=str(proj / "report.py"),
                           state=schedule.SENT,
                           claude_session_id="sess-a")])
    _write_transcript(projects_dir, "sess-a", str(proj), [
        _user(_pane_block(str(file)) + "run the report", T9),
        _assistant("done", T10),
    ])

    task = _tasks(client)[0]
    assert task["target"] == tasks_mod.canonical_fs_path(str(proj / "report.py"))


def test_a_scheduled_entry_target_that_is_gone_falls_back_to_its_folder(
        client, projects_dir, state_dir, tmp_path):
    """A turn that renamed or split the task's file must not strand the task
    on a path that is gone: while the folder is there the row names the
    folder, which is where `agent._start` runs the follow-up (Akshil,
    2026-11-08)."""
    _already_using(state_dir)
    proj = tmp_path / "wave"
    proj.mkdir()
    _seed_schedule([_entry("e1", "run the report", T9,
                           target=str(proj / "split_away.py"),
                           state=schedule.SENT,
                           claude_session_id="sess-a")])
    _write_transcript(projects_dir, "sess-a", str(proj), [
        _user("run the report", T9),
        _assistant("done", T10),
    ])

    task = _tasks(client)[0]
    assert task["target"] == tasks_mod.canonical_fs_path(str(proj))


def test_a_gone_entry_target_in_a_gone_folder_keeps_its_own_path(
        client, projects_dir, state_dir, tmp_path):
    """No folder to fall back to: the row keeps naming the path, so the
    missing-folder state still reads off it."""
    _already_using(state_dir)
    gone = tmp_path / "gone" / "report.py"
    _seed_schedule([_entry("e1", "run the report", T9,
                           target=str(gone),
                           state=schedule.SENT,
                           claude_session_id="sess-a")])
    _write_transcript(projects_dir, "sess-a", str(tmp_path / "gone"), [
        _user("run the report", T9),
        _assistant("done", T10),
    ])

    task = _tasks(client)[0]
    assert task["target"] == tasks_mod.canonical_fs_path(str(gone))


def test_a_gone_folder_target_keeps_its_own_path(
        client, projects_dir, state_dir, tmp_path):
    """A gone FOLDER (no extension — a deleted canvas clone) does not walk up
    into its parent: the row keeps naming it (Bugbot #2195)."""
    _already_using(state_dir)
    gone = tmp_path / "deleted_clone"
    _seed_schedule([_entry("e1", "tidy the canvas", T9,
                           target=str(gone),
                           state=schedule.SENT,
                           claude_session_id="sess-a")])
    _write_transcript(projects_dir, "sess-a", str(gone), [
        _user("tidy the canvas", T9),
        _assistant("done", T10),
    ])

    task = _tasks(client)[0]
    assert task["target"] == tasks_mod.canonical_fs_path(str(gone))


def test_started_is_the_clock_that_does_not_move_while_last_active_does(
        client, projects_dir, state_dir):
    """`started` names when the conversation BEGAN, `last_active` when it last
    said something. The Cards wall orders by the first one precisely because the
    second one climbs on every write, and a wall of live chats that re-sorts
    itself while its runs are talking is one the reader cannot watch (Akshil,
    2026-09-03: "when i create a new task the layout shifts multiple times")."""
    _already_using(state_dir)
    _write_transcript(projects_dir, "sess-a", "/home/me/proj", [
        _user("start it", T9),
        _assistant("working", T10),
    ])
    first = _tasks(client)[0]
    assert first["started"] == tasks_mod.tasks_store.epoch(T9)
    assert first["last_active"] > first["started"]

    # The run says something an hour later: the row's activity moves, its start
    # does not. This is the whole contract the wall's order rests on.
    _write_transcript(projects_dir, "sess-a", "/home/me/proj", [
        _user("start it", T9),
        _assistant("working", T10),
        _assistant("still working", T11),
    ])
    later = _tasks(client)[0]
    assert later["started"] == first["started"]
    assert later["last_active"] > first["last_active"]


def test_started_does_not_move_when_the_transcript_shows_up(
        client, projects_dir, state_dir):
    """A scheduled run is listed before it has said anything, and again after.
    `started` is the same number both times.

    bugbot, PR #984. It used to be `_place`'s `order`, which SWITCHES SOURCE at
    exactly that moment — the entry's `created` while there is no transcript, the
    transcript's first record once there is one. Harmless for `order`'s own job
    (allocating a task number once), and not harmless at all for the Cards wall,
    which orders by this to stop a card moving after it appears: the switch is a
    card jumping the moment its run speaks. Taking the EARLIEST of the two pins
    it, because `created` always precedes anything the run says."""
    _already_using(state_dir)
    # Scheduled a day before it fires, and it fires an hour before it speaks —
    # the gap that made the two clocks disagree.
    _seed_schedule([_entry("e1", "run the report", T10, created=T9,
                           state=schedule.SENT,
                           claude_session_id="sess-a")])

    before = _tasks(client)[0]
    assert before["started"] == tasks_mod.tasks_store.epoch(T9)

    # The run opens its session and says its first thing an hour later.
    _write_transcript(projects_dir, "sess-a", "/home/me/proj", [
        _user("run the report", T11),
        _assistant("done", T11),
    ])
    after = _tasks(client)[0]
    assert after["started"] == before["started"], (
        "the transcript's arrival must not restamp a task that already began"
    )
    # ...while `order` itself is untouched: it still switches, because task-number
    # allocation is a different question and this fix must not answer it.
    assert after["last_active"] > after["started"]


def test_started_is_the_transcript_head_for_a_task_with_no_entry(
        client, projects_dir, state_dir):
    """A chat typed into a terminal has no scheduled entry and therefore no
    `created`. Its transcript's FIRST line is the one line in it that never
    changes, so that is the stamp — equally fixed, by a different route."""
    _already_using(state_dir)
    _write_transcript(projects_dir, "sess-b", "/home/me/proj", [
        _user("hello", T9),
        _assistant("hi", T10),
    ])
    task = _tasks(client)[0]
    assert task["started"] == tasks_mod.tasks_store.epoch(T9)


BIG_BODY = "a large message body the sidebar must not receive" + " pad" * 400


def test_sidebar_pulse_is_the_compact_projection_of_the_task_rows(
        client, projects_dir, state_dir):
    """The sidebar gets the same state without downloading page-only content."""
    _already_using(state_dir)
    _write_transcript(projects_dir, "sess-a", "/home/me/proj", [
        _user(BIG_BODY, T9),
        _assistant("done", T10),
        _ai_title("A page-only title"),
    ])

    full = _tasks(client)
    pulse = _pulse(client)

    # `project` rides along for the sidebar's Current apps section (D487), and
    # `task_id`/`title`/`target`/`session_id` for the Notifications section's
    # needs-attention rows (2026-09-03), which have to NAME the waiting task and
    # then open its conversation. Four short strings on a row that is being built
    # anyway; the alternative was a second /api/tasks poll from the status bar.
    # `happened_at` (2026-09-07) is the Projects section's change detector: the
    # desk refetches when a task actually ran, which `last_active` cannot say
    # (it keeps a scheduled due time for sorting). `next_run` (2026-09-09) is
    # for the Tasks page's own first paint: it builds rows from these before its
    # listing answers, and the Board's Upcoming lane sorts by the next run.
    pulse_fields = (
        "key", "status", "unread", "last_active", "project",
        "task_id", "icon_slot", "icon_picked", "title", "target", "session_id", "happened_at",
        # The open-chat reader's news counter (D1693): a hand-made unread mark
        # on a chat on screen holds until it moves.
        "happened_count",
        "next_run", "next_run_entry", "next_run_repeats",
        # ...and where the row stands in its folder's line (2026-09-12): the
        # sidebar's Current apps section prints "n queued" beside "n running",
        # and a queued row has to be able to say whether it runs next — plus the
        # session that "behind TASK-041" opens, and how many of this row's own
        # messages are waiting behind it.
        "queue_position", "queue_ahead", "queue_priority",
        "queue_ahead_session", "queue_waiting",
        # "cli"/"sdk-cli"/None (2026-09-18): the notification hook's terminal-
        # session gate reads this off the pulse row, not `/api/tasks`.
        "entrypoint",
        # Which agent ran it (2026-10-16, docs/COPILOT_BACKEND.md D18): the
        # finished-task notice names it.
        "backend",
        # The canvas a task is on (2026-10-20): the notification's door is the
        # canvas page for a canvas task, like the Tasks page's.
        "canvas",
        # Held background work (2026-10-21): the sidebar paints such a row as
        # running, like the Tasks page, and needs the list to know.
        "background_jobs",
        # The rail's favourites (2026-11-03): the card star and its open card
        # — and when it was starred (2026-11-05), the favourites' sort key.
        "starred", "starred_open", "starred_at",
    )
    # What the finished/needs-input notice titles a task by (the newest user
    # message unless renamed): riding only when the row has them.
    title_fields = ("title_source", "last_message")  # + title_mode, flag-gated
    assert pulse == [
        {field: row[field] for field in pulse_fields + title_fields if field in row}
        for row in full
    ]
    assert set(pulse[0]) == set(pulse_fields) | {f for f in title_fields if f in full[0]}
    # COMPACT IS ABOUT THE HEAVY FIELDS, not about how many there are: what this
    # endpoint exists to leave behind is the parsed transcript — the message
    # previews and the description — never a title of a few dozen characters.
    assert "messages" not in pulse[0]
    assert "description" not in pulse[0]
    # Only a capped first line of the newest message rides (the notice title),
    # never the body.
    assert BIG_BODY not in json.dumps(pulse)
    assert len(json.dumps(pulse)) < len(json.dumps(full)) / 2


def test_the_last_ai_title_wins(client, projects_dir):
    """Claude Code re-emits the record every turn and the title tracks the
    conversation — the first one is what the session looked like before it was
    about anything."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("hello", T9),
        _ai_title("Untitled exploration"),
        _user("now build the parser", T10),
        _ai_title("Build the transcript parser"),
    ])
    task = _tasks(client)[0]
    assert task["title"] == "Build the transcript parser"
    assert task["title_source"] == "ai"


def test_the_title_falls_back_to_the_first_message(client, projects_dir):
    """A session with no ai-title yet still needs a name, and the first line of
    the first message is what the user will recognise."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("check the deploy\nand tell me what broke", T9),
        _assistant("ok", T10),
    ])
    task = _tasks(client)[0]
    assert task["title"] == "check the deploy"
    assert task["title_source"] == "message"


def test_a_title_read_off_a_scheduled_entry_says_which_message_it_read(
        client, tmp_path):
    """The message branch has TWO sources and only one of them is a name.

    With no transcript to read a first prompt from, the earliest scheduled
    entry's message is the best the server has — but on a task scheduled from
    the New task form that message IS what the user typed into the ask box, so a
    client prefilling Title from it duplicates the description into the name.
    `entry` is the row saying which of the two it read, because the client cannot
    tell them apart by looking at the string."""
    _seed_schedule([_entry("e1", "pull today's news\nand file it", T12,
                           target=str(tmp_path))])
    task = _tasks(client)[0]
    assert task["title"] == "pull today's news"
    assert task["title_source"] == "entry"


def test_the_sessions_own_first_prompt_outranks_the_entry_that_asked_it(
        client, projects_dir, tmp_path):
    """Both sources present. The transcript's first prompt is the session's own
    opening line and stays `message`; the entry fallback is only for a session
    whose transcript says nothing."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("check the deploy",
                                                          T9)])
    _seed_schedule([_entry("e1", "pull today's news", T9, state=schedule.SENT,
                           fired=T9, turn="ok", claude_session_id="sess-a")])
    task = _by_key(client)["sess-a"]
    assert task["title"] == "check the deploy"
    assert task["title_source"] == "message"


def test_an_explicit_user_title_beats_the_ai_one(client, projects_dir):
    """What the user called it wins over what Claude Code called it."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("pull the news", T9), _ai_title("News puller"),
    ])
    _seed_schedule([_entry("e1", "pull the news", T9, state=schedule.SENT,
                           fired=T9, turn="ok", claude_session_id="sess-a",
                           title="Morning briefing")])
    task = _tasks(client)[0]
    assert task["title"] == "Morning briefing"
    assert task["title_source"] == "user"


def test_a_title_derived_from_the_entrys_own_message_is_not_a_user_name(
        client, projects_dir):
    """The one-box New task form saves the first line of the message as the
    entry's title; that is not a name the user chose, so it must not block the
    message / AI title steps."""
    msg = "/development:investigate on windows:\nFused Render - problem report\n..."
    _write_transcript(projects_dir, "sess-a", "/p", [_user(msg, T9)])
    _seed_schedule([_entry("e1", msg, T9, state=schedule.SENT, fired=T9,
                           turn="ok", claude_session_id="sess-a",
                           title="/development:investigate on windows:")])
    task = _tasks(client)[0]
    assert task["title"] == "/development:investigate on windows:"
    assert task["title_source"] == "message"


def test_the_usage_limit_comeback_title_is_not_a_user_name(client, projects_dir):
    """The chat files its usage-limit continuation under a fixed title; the
    session keeps the name it already had instead of taking that one."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("pull the news", T9), _ai_title("News puller"),
    ])
    _seed_schedule([_entry("e1", schedule.COMEBACK_PROMPT, T10,
                           state=schedule.SENT, fired=T10, turn="ok",
                           claude_session_id="sess-a",
                           title=tasks_mod.COMEBACK_TITLE)])
    task = _tasks(client)[0]
    assert (task["title"], task["title_source"]) == ("News puller", "ai")


def test_a_users_own_entry_titled_like_the_comeback_is_a_user_name(
        client, projects_dir):
    """Only the comeback's BOTH marks (title and fixed prompt) make it the
    chat's comeback; a person's own message under that title is their name."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("pull the news", T9), _ai_title("News puller"),
    ])
    _seed_schedule([_entry("e1", "carry on with the report", T10,
                           state=schedule.SENT, fired=T10, turn="ok",
                           claude_session_id="sess-a",
                           title=tasks_mod.COMEBACK_TITLE)])
    task = _tasks(client)[0]
    assert (task["title"], task["title_source"]) == (tasks_mod.COMEBACK_TITLE, "user")


_LONG_LINE = ("pull today's news and file it in the shared folder every "
              "morning before standup")
# What the New task form's shortTitle (TITLE_MAX = 60) makes of it: cut at the
# last space within the first 61 characters.
_LONG_CLAMP = "pull today's news and file it in the shared folder every"


@pytest.mark.parametrize("title", [_LONG_CLAMP, _LONG_CLAMP + "\u2026"])
def test_a_word_clamped_derived_title_is_not_a_user_name(
        client, projects_dir, title):
    msg = _LONG_LINE + "\nmore"
    assert len(_LONG_LINE) > 60 and _LONG_CLAMP == _LONG_LINE[:56]
    _write_transcript(projects_dir, "sess-a", "/p", [_user(msg, T9)])
    _seed_schedule([_entry("e1", msg, T9, state=schedule.SENT, fired=T9,
                           turn="ok", claude_session_id="sess-a",
                           title=title)])
    assert _tasks(client)[0]["title_source"] == "message"


def test_a_title_that_merely_starts_the_message_stays_user(client, projects_dir):
    """A caller naming a task "Fix" over "Fix the login redirect" chose that
    name; a shared prefix is not a derivation."""
    msg = "Fix the login redirect\nmore"
    _write_transcript(projects_dir, "sess-a", "/p", [_user(msg, T9)])
    _seed_schedule([_entry("e1", msg, T9, state=schedule.SENT, fired=T9,
                           turn="ok", claude_session_id="sess-a",
                           title="Fix")])
    task = _tasks(client)[0]
    assert (task["title"], task["title_source"]) == ("Fix", "user")


def test_an_arbitrary_prefix_title_of_a_long_line_stays_user(client, projects_dir):
    msg = _LONG_LINE + "\nmore"
    _write_transcript(projects_dir, "sess-a", "/p", [_user(msg, T9)])
    _seed_schedule([_entry("e1", msg, T9, state=schedule.SENT, fired=T9,
                           turn="ok", claude_session_id="sess-a",
                           title="pull today's news and file it")])
    assert _tasks(client)[0]["title_source"] == "user"


def test_an_explicit_title_unrelated_to_the_message_stays_user(
        client, projects_dir):
    _write_transcript(projects_dir, "sess-a", "/p", [_user("pull the news", T9)])
    _seed_schedule([_entry("e1", "pull the news", T9, state=schedule.SENT,
                           fired=T9, turn="ok", claude_session_id="sess-a",
                           title="Morning briefing")])
    assert _tasks(client)[0]["title_source"] == "user"


def test_a_renamed_title_still_beats_a_derived_entry_title(client, projects_dir):
    _write_transcript(projects_dir, "sess-a", "/p", [_user("pull the news", T9)])
    _seed_schedule([_entry("e1", "pull the news", T9, state=schedule.SENT,
                           fired=T9, turn="ok", claude_session_id="sess-a",
                           title="pull the news")])
    assert _rename(client, "sess-a", "My name").status_code == 200
    row = _tasks(client)[0]
    assert (row["title"], row["title_source"]) == ("My name", "renamed")


def test_a_corrupt_line_costs_that_line_and_nothing_else(client, projects_dir):
    """A truncated write — the shape a transcript takes for the seconds a turn
    is in flight — must not take the listing down with it."""
    path = _write_transcript(projects_dir, "sess-a", "/p", [
        _user("first", T9), _ai_title("A title"),
    ])
    with open(path, "a", encoding="utf-8") as f:
        f.write('{"type": "user", "message": {"role": "us\n')
        f.write(json.dumps(_user("second", T10, uuid="u2")) + "\n")

    task = _tasks(client)[0]
    assert task["message_count"] == 2
    assert [m["body"] for m in task["messages"]] == ["second", "first"]


def test_the_machinery_claude_code_writes_is_not_a_message(client,
                                                           projects_dir):
    """A finished subagent reporting back, a slash command's name and its
    stdout: `type: user` records the user did not write. On a real machine they
    were a third of everything in the store."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("fix the parser", T9, uuid="u1"),
        _user("<task-notification>\n<task-id>b</task-id>", T10, uuid="u2"),
        _user("<local-command-stdout>Set mode</local-command-stdout>", T11,
              uuid="u3"),
        {"type": "user", "timestamp": T11, "uuid": "u4", "isMeta": True,
         "message": {"role": "user", "content": "Caveat: the messages below"}},
        _user("now ship it <system-reminder>be careful</system-reminder>", T12,
              uuid="u5"),
    ])
    task = _tasks(client)[0]
    assert task["message_count"] == 2
    assert [m["body"] for m in task["messages"]] == [
        "now ship it <system-reminder>be careful</system-reminder>",
        "fix the parser",
    ], "a tag further in leaves a real message real"


def test_a_prepended_app_state_block_does_not_eat_what_the_user_typed(
        client, projects_dir):
    """THE OTHER HALF of the bug above, and the expensive half. The tags in that
    test are machinery all the way down; `<live-app-state>` is not — the
    fused-render Claude page PREPENDS it (and the pane shots, and the annotation
    notes) to what the user actually typed. Dropping the record on sight of the
    tag deleted the human's message: 33 rows in one real store reported
    `message_count == 0` while carrying a message exactly this shape."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user(records.prefixed(records.APP_STATE, records.PANE_SHOT,
                               records.PROSE), T9, uuid="u1"),
        _user(records.prefixed(records.APP_STATE, records.ANNOTATION,
                               records.ANNOTATED_ASK), T10, uuid="u2"),
    ])
    task = _tasks(client)[0]
    assert task["message_count"] == 2
    assert [m["body"] for m in task["messages"]] == [
        records.ANNOTATED_ASK, records.PROSE,
    ], "the blocks are a prefix, not the message"
    # …and the row is named with those words rather than with the tag. Before
    # this, 44 rows on one machine were titled a literal opening tag.
    assert task["title"] == records.PROSE
    assert task["title_source"] == "message"


def test_a_wordless_screenshot_send_is_a_message_named_for_what_it_carried(
        client, projects_dir):
    """The one case where a STRIP tag still yields nothing: annotations or a
    screenshot with no typed words. Real, and until 2026-09-18 this page dropped
    it — so a chat where every send was a comment on the app and a tap of Send
    had no messages here at all, and therefore (`_status` derives from the
    messages) no status either.

    The body is the CHAT'S OWN LABEL for such a send, not a sentence of ours:
    `stripBlocks` substitutes "pane screenshot" into the bubble and the row now
    shows the same words (`tasks_store.carried_words`)."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user(records.prefixed(records.APP_STATE, records.PANE_SHOT), T9,
              uuid="u1"),
        _user("and now make it green", T10, uuid="u2"),
    ])
    task = _tasks(client)[0]
    assert task["message_count"] == 2
    assert [m["body"] for m in task["messages"]] == [
        "and now make it green", "pane screenshot"]
    # …and the row is still named by the WORDS. A marker is what a send is
    # called when it said nothing; it never outranks a message that did.
    assert task["title"] == "and now make it green"


def test_a_send_with_only_annotations_is_a_message_named_by_the_notes(
        client, projects_dir):
    """The shape the bug was reported on: comment on the app, send without
    typing. The notes the user wrote on the pins ARE the message — the marker is
    only for pins nobody wrote on."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user(records.prefixed(records.APP_STATE, records.PANE_SHOT,
                               records.ANNOTATION_TAGGED), T9, uuid="u1"),
        _user(records.prefixed(records.APP_STATE, records.PANE_SHOT,
                               records.ANNOTATION_TAGGED_SILENT), T10,
              uuid="u2"),
    ])
    task = _tasks(client)[0]
    assert task["message_count"] == 2
    assert [m["body"] for m in task["messages"]] == [
        "annotations + pane screenshot", records.ANNOTATION_TAGGED_NOTES]


def test_a_session_that_only_ran_a_slash_command_is_named_the_command(
        client, projects_dir):
    """An honest title for a genuinely wordless session. `/making-a-release` is
    a true and useful thing to call this thread; the alternative the row had was
    the envelope quoted back at the user as its own name."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user(records.SLASH_COMMAND, T9, uuid="u1"),
        _user(records.LOCAL_COMMAND_STDOUT, T10, uuid="u2"),
    ])
    task = _tasks(client)[0]
    assert task["message_count"] == 0, "a slash command is not a message"
    assert task["title"] == "/making-a-release"
    assert task["title_source"] == "command"


def test_a_session_with_nothing_at_all_is_left_for_the_client_to_word(
        client, projects_dir):
    """No prose, no command: the server says NOTHING rather than inventing a
    string. A `(no messages)` label is the client's wording to choose, and a
    server that shipped one would have it prefilled into a Title field and saved
    as a task's permanent name."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user(records.TASK_NOTIFICATION, T9, uuid="u1"),
    ])
    task = _tasks(client)[0]
    assert task["message_count"] == 0
    assert task["title"] == ""


def test_an_unreadable_transcript_does_not_hide_the_others(client, projects_dir):
    d = projects_dir / "-broken"
    d.mkdir()
    (d / "sess-bad.jsonl").write_text("not json at all\n")
    _write_transcript(projects_dir, "sess-ok", "/p", [_user("hi", T9)])

    keys = {t["key"] for t in _tasks(client)}
    assert "sess-ok" in keys


# ------------------------------------------------------- messages and numbers


def test_only_the_three_newest_messages_ride_along(client, projects_dir):
    """The accordion shows three and offers Show more; the ids still count from
    the bottom of the whole thread."""
    records = []
    for n in range(1, 6):
        records.append(_user(f"message {n}", f"2026-08-16T0{n}:00:00Z",
                             uuid=f"u{n}"))
    _write_transcript(projects_dir, "sess-a", "/p", records)

    task = _tasks(client)[0]
    assert task["message_count"] == 5
    assert [m["message_id"] for m in task["messages"]] == [
        "MSG-005", "MSG-004", "MSG-003"]
    assert [m["body"] for m in task["messages"]] == [
        "message 5", "message 4", "message 3"]


# -------------------------------------------- the newest thing the user said
#
# `last_message` is the newest thing the user said, carried on every listing
# row (it was gated on the `task_card_last_message` pref until 2026-09-20),
# and the rule is "the newest PROMPT".
# Claude's replies are never candidates (Akshil, 2026-09-19): a title that
# tracked the answer changed under the reader every turn.


def test_the_last_message_is_the_prompt_even_when_claude_answered_last(
        client, projects_dir):
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("run the migration\nand then tidy up", T9),
        _assistant("Ran the migration, 3 tables updated", T10),
    ])

    said = _tasks(client)[0]["last_message"]
    assert said["role"] == "user"
    # ONE LINE of it, which is all a card's title row can draw.
    assert said["text"] == "run the migration"
    assert said["at"] == tasks_store.epoch(T9)


def test_the_last_message_is_the_prompt_while_the_answer_is_still_coming(
        client, projects_dir):
    _write_transcript(projects_dir, "sess-a", "/p", [
        _assistant("older answer", T9),
        _user("now do the other one", T10),
    ])

    said = _tasks(client)[0]["last_message"]
    assert said["role"] == "user"
    assert said["text"] == "now do the other one"


def test_the_reply_shown_is_the_one_to_the_newest_message(
        client, projects_dir):
    """`last_reply` belongs to a turn (Akshil, 2026-09-21: "the response is from
    the older task"): a row titled by the reader's newest send prints Claude's
    reply only if it came AFTER that send. Blank until it does."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("run the migration", T9),
        _assistant("Ran the migration, 3 tables updated", T10),
        _user("now tidy up", T11),
    ])
    row = _tasks(client)[0]
    assert row["last_message"]["text"] == "now tidy up"
    assert row["last_reply"] == ""

    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("run the migration", T9),
        _assistant("Ran the migration, 3 tables updated", T10),
        _user("now tidy up", T11),
        _assistant("Tidied.", T12),
    ])
    row = _tasks(client)[0]
    assert row["last_reply"] == "Tidied."


def test_a_run_now_on_a_later_dated_message_does_not_hide_its_reply(
        client, projects_dir):
    """`last_message.at` is when the message was SAID (Bugbot, PR #1295): a
    scheduled message's due time never moves, so a Run-now on one dated for
    next week must not leave the reply hidden until then."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("the first ask", T9),
        _user("run the weekly report", T11),
        _assistant("Report ready", T12),
    ])
    schedule._write([_entry("e1", "run the weekly report", "2026-08-23T09:00:00Z",
                            session_id="sess-a", state=schedule.SENT,
                            fired=T11, run_now_at=T11, turn="done",
                            claude_session_id="sess-a")])
    row = _tasks(client)[0]
    assert row["last_message"]["text"] == "run the weekly report"
    assert row["last_message"]["at"] == tasks_store.epoch(T11)
    assert row["last_reply"] == "Report ready"


def test_the_last_message_agrees_with_the_rows_newest_message(
        client, projects_dir):
    """Read off the same merged thread `messages` is cut from (review,
    2026-09-19): a scheduled occurrence that FIRED titles the row, while one
    still pending — the thread's newest message, but not one the user has sent
    — does not, and the row keeps the prompt before it."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("first thing", T9),
    ])
    _seed_schedule([
        _entry("e1", "pull today's news", T10, state=schedule.SENT, fired=T10,
               turn="ok", claude_session_id="sess-a"),
        _entry("e2", "tomorrow's news", T12, claude_session_id="sess-a"),
    ])

    row = _tasks(client)[0]
    assert [m["body"] for m in row["messages"]] == [
        "tomorrow's news", "pull today's news", "first thing"]
    assert row["last_message"] == {
        "role": "user", "text": "pull today's news",
        "at": tasks_store.epoch(T10)}


def test_a_send_that_has_not_reached_disk_titles_the_row_at_once(
        client, projects_dir):
    # The just-sent mark is the newest message in the thread the moment the
    # page sends it (`_fold_sent_mark`), so the title moves in the same poll
    # `messages[0]` does, not one transcript flush later.
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("go", _near_now(-30), uuid="u1"),
        _assistant("all done", _near_now(-6)),
    ])
    tasks_watch.mark_running("sess-a", text="and now the follow-up")
    row = _by_key(client)["sess-a"]
    assert row["messages"][0]["body"] == "and now the follow-up"
    assert row["last_message"]["text"] == "and now the follow-up"


def test_a_typed_slash_command_does_not_title_the_row_while_it_runs(
        client, projects_dir):
    # "/compact" typed into the composer rides the live send mark as raw
    # words; on disk the CLI files it as an envelope `_prompt` drops. For the
    # seconds it ran, the row read "/compact" (Akshil, 2026-09-24). A path is
    # not a command.
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("hello world", T9),
        _assistant("Ready.", T10),
    ])
    tasks_watch.mark_running("sess-a", text="/compact")
    row = _by_key(client)["sess-a"]
    assert row["last_message"]["text"] == "hello world"
    assert row["title"] == "hello world"
    tasks_watch.mark_running("sess-a", text="/Users/me/notes.md please read")
    row = _by_key(client)["sess-a"]
    assert row["last_message"]["text"] == "/Users/me/notes.md please read"


def test_a_subagent_brief_is_not_a_prompt(client, projects_dir):
    """`isSidechain` is a prompt written FOR a subagent. Every other reader of
    a transcript's prompts skips it (tasks_store.head, agent.py); the listing's
    own reader did not, so a brief could be the row's newest message and its
    count — a message the chat never shows."""
    brief = _user("You are a subagent. Investigate the cache.", T10)
    brief["isSidechain"] = True
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("look into the cache", T9), brief,
    ])

    row = _tasks(client)[0]
    assert row["message_count"] == 1
    assert row["last_message"]["text"] == "look into the cache"


def test_an_api_error_leaves_the_prompt_as_the_last_message(
        client, projects_dir):
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("run the migration", T9),
        _api_error("You've hit your session limit", T10),
    ])

    task = _tasks(client)[0]
    # "session limit" is the plan's usage limit, which the row names as its own
    # kind of failure (`_LIMIT_HINTS`, the project queue's Blocked-with-a-clock).
    assert task["blocked_reason"] == "usage_limit"
    assert task["last_message"]["role"] == "user"
    assert task["last_message"]["text"] == "run the migration"


def test_the_interrupt_marker_is_not_the_last_message(
        client, projects_dir):
    # Hit stop, then leave: the CLI writes `[Request interrupted by user]` as a
    # user row with a real uuid. Not something the reader said — neither a
    # message nor the title (Akshil, 2026-09-19). Both marker forms.
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("run the migration", T9),
        _user("[Request interrupted by user for tool use]", T10, uuid="u2"),
        _user("[Request interrupted by user]\n", T11, uuid="u3"),
    ])

    row = _tasks(client)[0]
    assert row["message_count"] == 1
    assert row["last_message"]["text"] == "run the migration"
    # ...while a prompt that merely TALKS about the marker is the reader's.
    _write_transcript(projects_dir, "sess-b", "/q", [
        _user("why did [Request interrupted by user] appear?", T9),
    ])
    rows = {r["last_message"]["text"] for r in _tasks(client)
            if r.get("last_message")}
    assert "why did [Request interrupted by user] appear?" in rows


def test_a_stopped_turn_prints_interrupted_where_the_reply_goes(
        client, projects_dir):
    """Hit stop: the row's reply slot says "Interrupted by you" — always, even
    when Claude got a first line out before the stop (Akshil, 2026-09-23). The
    next turn's reply takes the slot back; a new send with no reply yet blanks
    it like any other turn."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("draft an essay", T9),
        _assistant("Here is a first draft", T10),
        _user("[Request interrupted by user]", T11, uuid="u2"),
    ])
    row = _tasks(client)[0]
    assert row["last_message"]["text"] == "draft an essay"
    assert row["last_reply"] == "Interrupted by you"

    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("draft an essay", T9),
        _assistant("Here is a first draft", T10),
        _user("[Request interrupted by user]", T11, uuid="u2"),
        _user("shorter please", T12),
    ])
    row = _tasks(client)[0]
    assert row["last_reply"] == ""

    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("draft an essay", T9),
        _assistant("Here is a first draft", T10),
        _user("[Request interrupted by user for tool use]", T11, uuid="u2"),
        _user("shorter please", T12),
        _assistant("Done: 200 words.", "2026-08-16T13:00:00Z"),
    ])
    row = _tasks(client)[0]
    assert row["last_reply"] == "Done: 200 words."

    # A compaction can replay an OLDER assistant row after the marker
    # (`_ORDER_SLACK`); the stop still stands.
    _write_transcript(projects_dir, "sess-b", "/q", [
        _user("draft an essay", T9),
        _user("[Request interrupted by user]", T11, uuid="u2"),
        _assistant("Here is a first draft", T10),
    ])
    rows = {r["last_message"]["text"]: r["last_reply"] for r in _tasks(client)
            if r.get("last_message")}
    assert rows["draft an essay"] == "Interrupted by you"

    # ...and the other way round (Bugbot, PR #1317): an OLDER stop marker
    # replayed after a later turn's reply does not take that reply's place.
    _write_transcript(projects_dir, "sess-c", "/r", [
        _user("draft an essay", T9),
        _user("shorter please", T10),
        _assistant("Done: 200 words.", T12),
        _user("[Request interrupted by user]", T11, uuid="u2"),
    ])
    rows = {r["last_message"]["text"]: r["last_reply"] for r in _tasks(client)
            if r.get("last_message")}
    assert rows["shorter please"] == "Done: 200 words."


def test_the_compact_summary_is_not_the_last_message(client, projects_dir):
    # /compact writes its recap as a `user` row (`isCompactSummary`), not
    # `isMeta`. Not something the reader said: neither the title nor a send
    # that hides the last reply (Akshil, 2026-09-23).
    recap = _user("This session is being continued from a previous "
                  "conversation that ran out of context.", T11, uuid="u3")
    recap["isCompactSummary"] = True
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("run the migration", T9),
        _assistant("Ran it.", T10),
        recap,
    ])
    row = _tasks(client)[0]
    assert row["message_count"] == 1
    assert row["last_message"]["text"] == "run the migration"
    assert row["title"] == "run the migration"
    assert row["last_reply"] == "Ran it."


def test_a_task_with_nothing_said_in_it_has_no_last_message(
        client, tmp_path):
    # A scheduled message that has not run: no transcript, nothing said. The
    # card falls back to the task's own title.
    _seed_schedule([_entry("e1", "water the plants", time.time() + 3600,
                           target=str(tmp_path))])
    assert _tasks(client)[0]["last_message"] is None


def test_a_task_claude_has_only_replied_in_has_no_last_message(
        client, projects_dir):
    # Nothing the USER said: the field is null and the card keeps its title.
    _write_transcript(projects_dir, "sess-a", "/p", [
        _assistant("Hello, how can I help?", T9),
    ])
    assert _tasks(client)[0]["last_message"] is None


def test_the_last_message_survives_an_incremental_re_read(
        client, projects_dir):
    # The scan is incremental, so the SECOND poll — which reads no new bytes at
    # all — must answer the same as the first rather than blanking the field.
    path = _write_transcript(projects_dir, "sess-a", "/p", [
        _user("run the migration", T9),
        _assistant("Ran it", T10),
    ])
    assert _tasks(client)[0]["last_message"]["text"] == "run the migration"
    assert _tasks(client)[0]["last_message"]["text"] == "run the migration"

    # …a reply appended after it changes nothing…
    with open(path, "a", encoding="utf-8") as f:
        f.write(json.dumps({**_assistant("Then tidied up", T11),
                            "cwd": "/p", "sessionId": "sess-a",
                            "uuid": "sess-a-2"}) + "\n")
    assert _tasks(client)[0]["last_message"]["text"] == "run the migration"

    # …and a prompt appended after THAT wins, which is what makes the field
    # track the conversation rather than freeze on its first prompt.
    with open(path, "a", encoding="utf-8") as f:
        f.write(json.dumps({**_user("now the other one", T11, uuid="u3"),
                            "cwd": "/p", "sessionId": "sess-a"}) + "\n")
    assert _tasks(client)[0]["last_message"]["text"] == "now the other one"


def test_a_tool_only_turn_still_clears_a_failed_mark(client, projects_dir):
    # A tool_use row whose INPUT carries text blocks passes `_line_verdict`'s
    # substring screen as an ordinary assistant reply, and an ordinary reply
    # after an API error means the turn was retried and answered: `failed`
    # clears. This is the one thing an assistant line still contributes to the
    # scan now that its words are never kept.
    path = _write_transcript(projects_dir, "sess-a", "/p", [
        _user("run the migration", T9),
        _api_error("Wi-Fi off", T10),
    ])
    assert _tasks(client)[0]["failed"] is True

    record = {"type": "assistant", "timestamp": T11, "cwd": "/p",
              "sessionId": "sess-a", "uuid": "sess-a-2",
              "message": {"role": "assistant",
                          "content": [{"type": "tool_use", "id": "t1",
                                       "name": "Write",
                                       "input": {"blocks": [
                                           {"type": "text", "text": "x"}]}}]}}
    with open(path, "a", encoding="utf-8") as f:
        f.write(json.dumps(record) + "\n")
    assert _tasks(client)[0]["failed"] is False


def test_a_single_row_answer_carries_no_last_message(client, projects_dir):
    # The listing carries the field; the single-row doors (a `/messages` read)
    # do not — nothing there draws it, so the key is ABSENT, not null.
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("run the migration", T9),
        _assistant("Ran it", T10),
    ])

    assert _tasks(client)[0]["last_message"]["text"] == "run the migration"
    assert "last_message" not in client.get("/api/tasks/sess-a/messages").json()


def test_show_more_returns_the_whole_thread_newest_first(client, projects_dir):
    records = [_user(f"message {n}", f"2026-08-16T0{n}:00:00Z", uuid=f"u{n}")
               for n in range(1, 6)]
    _write_transcript(projects_dir, "sess-a", "/p", records)

    r = client.get("/api/tasks/sess-a/messages")
    assert r.status_code == 200
    messages = r.json()["messages"]
    assert [m["message_id"] for m in messages] == [
        "MSG-005", "MSG-004", "MSG-003", "MSG-002", "MSG-001"]
    assert messages[0]["body"] == "message 5"


def test_an_unknown_task_is_a_404(client):
    assert client.get("/api/tasks/nope/messages").status_code == 404


# ------------------------------------------------------------ export (D1390)
#
# `GET /api/tasks/{key}/export` — the whole transcript as a file, Markdown by
# default (the Bots export's layout) or the parsed turns as JSON. The kebab's
# "Download transcript" and a bot's `fused.tasks.export` both read it.


def test_export_markdown_is_a_named_attachment_in_the_bots_layout(
        client, projects_dir):
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("run the migration", T9, uuid="u1"),
        _assistant("Ran it, 3 tables updated", T10),
    ])

    r = client.get("/api/tasks/sess-a/export")
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("text/markdown")
    disposition = r.headers["content-disposition"]
    assert disposition.startswith("attachment; filename=\"")
    assert disposition.endswith("-sess-a.md\"")
    assert "run-the-migration" in disposition
    body = r.text
    assert body.startswith("# run the migration — transcript\n")
    assert "Session: sess-a" in body
    assert "**You**" in body and "\nrun the migration\n" in body
    assert "**Claude**" in body and "Ran it, 3 tables updated" in body
    assert body.index("**You**") < body.index("**Claude**")


def test_export_markdown_names_what_each_tool_call_did(client, projects_dir):
    call = {"type": "assistant", "timestamp": T10,
            "message": {"role": "assistant", "content": [
                {"type": "tool_use", "id": "t1", "name": "Bash",
                 "input": {"command": "ls -la\npwd", "description": "List files"}}]}}
    _write_transcript(projects_dir, "sess-a", "/p", [_user("look", T9), call])

    body = client.get("/api/tasks/sess-a/export").text
    assert "- `Bash` List files" in body


def test_export_markdown_closes_a_tool_list_before_the_next_paragraph(
        client, projects_dir):
    call = {"type": "assistant", "timestamp": T10,
            "message": {"role": "assistant", "content": [
                {"type": "tool_use", "id": "t1", "name": "Read",
                 "input": {"file_path": "/p/a.py"}}]}}
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("look", T9), call, _assistant("Done reading", T10)])

    body = client.get("/api/tasks/sess-a/export").text
    assert "- `Read` /p/a.py\n\nDone reading\n" in body


def test_export_json_carries_the_parsed_turns_under_a_header(
        client, projects_dir):
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("run the migration", T9, uuid="u1"),
        _assistant("Ran it", T10),
    ])

    r = client.get("/api/tasks/sess-a/export", params={"format": "json"})
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("application/json")
    assert r.headers["content-disposition"].endswith("-sess-a.json\"")
    payload = r.json()
    assert payload["key"] == "sess-a"
    assert payload["session_id"] == "sess-a"
    assert payload["title"] == "run the migration"
    assert [t["role"] for t in payload["turns"]] == ["user", "assistant"]
    assert payload["turns"][0]["text"] == "run the migration"
    assert payload["turns"][0]["uuid"] == "u1"


def test_export_refuses_an_unknown_format_task_or_session(
        client, projects_dir):
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    assert client.get("/api/tasks/sess-a/export",
                      params={"format": "pdf"}).status_code == 400
    assert client.get("/api/tasks/nope/export").status_code == 404
    # A scheduled task that has not run has no session and nothing to export.
    _seed_schedule([_entry("e1", "later", _later())])
    r = client.get("/api/tasks/pending:e1/export")
    assert r.status_code == 409


def test_numbers_restart_per_project_and_survive_a_new_session(client,
                                                               projects_dir):
    _write_transcript(projects_dir, "sess-a", "/home/a", [_user("a", T9)])
    _write_transcript(projects_dir, "sess-b", "/home/a", [_user("b", T10)])
    _write_transcript(projects_dir, "sess-c", "/home/b", [_user("c", T11)])

    numbers = {t["key"]: t["task_id"] for t in _tasks(client)}
    assert numbers == {"sess-a": "TASK-001", "sess-b": "TASK-002",
                       "sess-c": "TASK-001"}

    # A later session must not disturb what is already numbered.
    _write_transcript(projects_dir, "sess-d", "/home/a", [_user("d", T12)])
    tasks_mod.reset_cache()
    again = {t["key"]: t["task_id"] for t in _tasks(client)}
    assert again["sess-a"] == "TASK-001"
    assert again["sess-d"] == "TASK-003"


def test_tasks_are_sorted_by_last_activity(client, projects_dir):
    _write_transcript(projects_dir, "old", "/p", [_user("old", T9)])
    _write_transcript(projects_dir, "new", "/p", [_user("new", T12)])
    assert [t["key"] for t in _tasks(client)] == ["new", "old"]


# --------------------------------------------------------------- the schedule


def test_a_pending_scheduled_message_is_a_task_with_no_session(client,
                                                               tmp_path,
                                                               state_dir):
    """§5: the row exists from creation, with an empty session id. Without it
    the Board's Upcoming column would always be empty, which is most of the
    point of the Board."""
    _already_using(state_dir)
    target = tmp_path / "proj" / "report.py"
    target.parent.mkdir()
    target.write_text("x = 1\n")
    _seed_schedule([_entry("20260817-090000-abc", "pull today's news", T12,
                           target=str(target))])

    task = _tasks(client)[0]
    assert task["key"] == "pending:20260817-090000-abc"
    assert task["session_id"] == ""
    assert task["task_id"] == "TASK-001"
    # A task on a FILE belongs to the folder (§2) — files and folders do not get
    # separate session pools — and keeps the file as its displayed target.
    assert task["project"] == tasks_mod.canonical_fs_path(str(target.parent))
    assert task["target"] == tasks_mod.canonical_fs_path(str(target))
    assert task["status"] == "upcoming"
    assert task["message_count"] == 1
    message = task["messages"][0]
    assert message["kind"] == "scheduled"
    assert message["state"] == "pending"
    assert message["entry_id"] == "20260817-090000-abc"
    assert message["unread"] is False, "nothing has happened to read yet"
    assert task["unread"] == 0


def test_a_fired_scheduled_message_is_one_message_not_two(client, projects_dir):
    """The send hands the entry's body to the session verbatim, so the entry
    and the transcript prompt are the SAME message. Listing both is the bug this
    join exists to prevent."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("pull today's news", T9, uuid="anchor-1"),
        _assistant("here it is", T10),
    ])
    _seed_schedule([_entry("e1", "pull today's news", T9, state=schedule.SENT,
                           fired=T9, turn="ok", claude_session_id="sess-a")])

    task = _tasks(client)[0]
    assert task["message_count"] == 1
    message = task["messages"][0]
    assert message["kind"] == "scheduled"
    assert message["entry_id"] == "e1"
    assert message["anchor"] == "anchor-1", "the join keeps the scroll target"
    assert message["turn"] == "done"


def test_a_thread_mixes_scheduled_and_typed_messages(client, projects_dir):
    """A task is a bag of messages and does not care where each came from."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("pull today's news", T9, uuid="a1"),
        _user("now summarise it", T10, uuid="a2"),
    ])
    _seed_schedule([
        _entry("e1", "pull today's news", T9, state=schedule.SENT, fired=T9,
               turn="ok", claude_session_id="sess-a"),
        _entry("e2", "pull today's news", T12, claude_session_id="sess-a"),
    ])

    r = client.get("/api/tasks/sess-a/messages")
    messages = r.json()["messages"]
    assert [(m["message_id"], m["kind"], m["state"]) for m in messages] == [
        ("MSG-003", "scheduled", "pending"),
        ("MSG-002", "chat", "sent"),
        ("MSG-001", "scheduled", "sent"),
    ]
    assert _tasks(client)[0]["message_count"] == 3


def test_a_recurring_template_is_not_a_message(client, projects_dir):
    """A template never fires — its materialised occurrence is the message."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([
        _entry("tpl", "every morning", T9, state=schedule.RECURRING,
               repeats="0 9 * * *", claude_session_id="sess-a"),
        _entry("occ", "every morning", T12, claude_session_id="sess-a",
               template_id="tpl"),
    ])
    task = _by_key(client)["sess-a"]
    assert task["message_count"] == 2
    assert [m["entry_id"] for m in task["messages"]] == ["occ", ""]
    assert task["messages"][0]["template_id"] == "tpl"


def test_immediate_reaches_the_message_the_calendar_reads(client, projects_dir):
    """WAS THIS PLANNED, or merely due? A task typed on the List or the Board
    with the when-row untouched runs now because "now" is the form's default —
    nobody put it on a Tuesday — and the calendar draws nothing for it
    (schedule-lib.taskChips). That reading is only possible if the flag the
    entry was created with survives onto the MESSAGE, because a due date says
    "now" for both kinds and the distinction cannot be re-derived later.

    Per message, not per task: "do this now" and "and again on Thursday" are one
    task with two very different messages, and only the second is a plan."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([
        _entry("now", "do it now", T9, claude_session_id="sess-a",
               immediate=True),
        _entry("thu", "and again", T12, claude_session_id="sess-a"),
    ])
    task = _by_key(client)["sess-a"]
    by_entry = {m["entry_id"]: m for m in task["messages"] if m["entry_id"]}
    assert by_entry["now"]["immediate"] is True
    assert by_entry["thu"]["immediate"] is False


def test_an_entry_stored_before_the_flag_existed_reads_as_planned(
        client, projects_dir):
    """The right default: every one of them came from a form that asked for a
    time, so they all belong on the calendar exactly as they always did."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([_entry("e1", "hello", T9, claude_session_id="sess-a")])
    messages = _by_key(client)["sess-a"]["messages"]
    scheduled = next(m for m in messages if m["kind"] == "scheduled")
    assert scheduled["immediate"] is False
    # A CHAT message never carries it at all: it was typed, so there was no
    # when-row for anybody to touch.
    assert "immediate" not in next(m for m in messages if m["kind"] == "chat")


def test_a_skipped_occurrence_reads_as_skipped_and_files_itself_away(
        client, projects_dir):
    """The user's skip and the loop's own missed verdict are the same fact about
    a repeating run, and schedule-lib.ts files both under Archive.

    The MESSAGE is filed; the task is only archived when everything in it is
    (`_message_archived`), so here the session's own prompt still speaks."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([_entry("occ", "every morning", T12, state=schedule.MISSED,
                           claude_session_id="sess-a", template_id="tpl")])
    task = _by_key(client)["sess-a"]
    assert task["messages"][0]["state"] == "skipped"
    assert task["status"] == "done"


def test_a_task_whose_session_has_no_transcript_still_lists(client, tmp_path):
    """The session may be seconds old, or its transcript may have moved. Either
    way the user's message is not dropped on the floor."""
    _seed_schedule([_entry("e1", "hello", T9, state=schedule.SENT, fired=T9,
                           turn="ok", claude_session_id="ghost",
                           target=str(tmp_path))])
    task = _by_key(client)["ghost"]
    assert task["session_id"] == "ghost"
    assert task["message_count"] == 1
    assert task["messages"][0]["kind"] == "scheduled"


def test_a_pending_row_keeps_its_number_when_it_finally_runs(client,
                                                             projects_dir,
                                                             tmp_path):
    """§5's whole point: the number is allocated at creation and the session id
    fills in later, so the row the user has been watching does not renumber the
    moment it does something."""
    _seed_schedule([_entry("e1", "pull the news", T9, target=str(tmp_path))])
    pending = _tasks(client)[0]
    assert pending["key"] == "pending:e1"
    number = pending["task_id"]

    # The first run mints a session id and writes a transcript.
    _write_transcript(projects_dir, "sess-a", str(tmp_path),
                      [_user("pull the news", T9, uuid="a1")])
    _seed_schedule([_entry("e1", "pull the news", T9, state=schedule.SENT,
                           fired=T9, turn="ok", claude_session_id="sess-a",
                           target=str(tmp_path))])
    tasks_mod.reset_cache()

    tasks = _tasks(client)
    assert len(tasks) == 1, "the pending row and the session are one task"
    assert tasks[0]["key"] == "sess-a"
    assert tasks[0]["task_id"] == number


# ------------------------------------------------ which session an entry is in


def test_a_pending_message_naming_a_session_is_that_session_s_task(
        client, projects_dir, tmp_path):
    """A message that has not run yet still KNOWS which conversation it is
    going to continue — that is what `session_id` is — so it belongs to that
    task now, not to a `pending:` row of its own beside it.

    Grouping on `claude_session_id` alone put a re-send queued behind the very
    turn it is re-asking, and a message scheduled out of an open chat, into a
    phantom second row that merged into the real one the moment the watcher
    reported."""
    _write_transcript(projects_dir, "sess-a", str(tmp_path),
                      [_user("pull the news", T9, uuid="a1")])
    _seed_schedule([_entry("e1", "try that again", T12, session_id="sess-a",
                           target=str(tmp_path))])

    tasks = _tasks(client)
    assert len(tasks) == 1, "one conversation, one row"
    assert tasks[0]["key"] == "sess-a"
    assert [m["entry_id"] for m in tasks[0]["messages"]] == ["e1", ""]
    assert tasks[0]["messages"][0]["state"] == "pending"


def test_a_named_pending_message_does_not_split_when_it_runs(
        client, projects_dir, tmp_path):
    """The queued half of the re-send story, end to end: the entry is one row
    while it waits, and the SAME one row once the watcher fills in the answer.
    No split on the way in, no duplicate on the way out, and no renumbering."""
    _write_transcript(projects_dir, "sess-a", str(tmp_path),
                      [_user("pull the news", T9, uuid="a1")])
    _seed_schedule([_entry("e1", "try that again", T12, session_id="sess-a",
                           target=str(tmp_path))])
    waiting = _tasks(client)
    assert [t["key"] for t in waiting] == ["sess-a"]
    number = waiting[0]["task_id"]

    _write_transcript(projects_dir, "sess-a", str(tmp_path), [
        _user("pull the news", T9, uuid="a1"),
        _user("try that again", T12, uuid="a2"),
    ])
    _seed_schedule([_entry("e1", "try that again", T12, session_id="sess-a",
                           state=schedule.SENT, fired=T12, turn="ok",
                           claude_session_id="sess-a", target=str(tmp_path))])
    tasks_mod.reset_cache()

    tasks = _tasks(client)
    assert len(tasks) == 1, "the answer agrees with the input: still one task"
    assert tasks[0]["key"] == "sess-a"
    assert tasks[0]["task_id"] == number
    assert tasks[0]["message_count"] == 2, "the join, not a second message"


def test_messages_with_no_session_stay_separate_tasks(client, tmp_path):
    """"" is not a session id — it is "start a fresh one" — so two messages
    that name none are two tasks. Letting the empty string group would collapse
    every unrelated fresh-session message on the machine into one row, which is
    a far worse bug than the one the fallback fixes."""
    _seed_schedule([
        _entry("e1", "one thing", T9, target=str(tmp_path)),
        _entry("e2", "another thing", T12, target=str(tmp_path)),
    ])
    assert sorted(t["key"] for t in _tasks(client)) == ["pending:e1",
                                                        "pending:e2"]


def test_the_session_a_run_landed_in_beats_the_one_it_asked_for(
        client, projects_dir, tmp_path):
    """Precedence is answer-first. A resume that forked into a new session RAN
    in `claude_session_id`, and that is the thread the message is in whatever
    it asked to resume."""
    _write_transcript(projects_dir, "asked", str(tmp_path),
                      [_user("earlier", T9, uuid="b1")])
    _write_transcript(projects_dir, "landed", str(tmp_path),
                      [_user("do the thing", T12, uuid="c1")])
    _seed_schedule([_entry("e1", "do the thing", T12, session_id="asked",
                           state=schedule.SENT, fired=T12, turn="ok",
                           claude_session_id="landed", target=str(tmp_path))])

    tasks = _by_key(client)
    assert tasks["landed"]["messages"][0]["entry_id"] == "e1"
    assert [m["entry_id"] for m in tasks["asked"]["messages"]] == [""]


def test_a_named_pending_message_makes_the_task_its_run_will_join(
        client, projects_dir, tmp_path):
    """A session with no transcript yet is still a task (it may be seconds old,
    or not started at all), and it must be the SAME task the run joins — one
    row that fills in, not a row that is replaced by a second one."""
    _seed_schedule([_entry("e1", "kick it off", T12, session_id="not-yet",
                           target=str(tmp_path))])
    waiting = _tasks(client)
    assert [t["key"] for t in waiting] == ["not-yet"]
    assert waiting[0]["session_id"] == "not-yet"
    assert waiting[0]["status"] == "upcoming"
    number = waiting[0]["task_id"]

    _write_transcript(projects_dir, "not-yet", str(tmp_path),
                      [_user("kick it off", T12, uuid="d1")])
    _seed_schedule([_entry("e1", "kick it off", T12, session_id="not-yet",
                           state=schedule.SENT, fired=T12, turn="ok",
                           claude_session_id="not-yet", target=str(tmp_path))])
    tasks_mod.reset_cache()

    tasks = _tasks(client)
    assert [t["key"] for t in tasks] == ["not-yet"]
    assert tasks[0]["task_id"] == number
    assert tasks[0]["message_count"] == 1


# -------------------------------------------------- when a task stops being one
#
# The rule: a task that NEVER RAN disappears when its work is cancelled; a task
# that HAS run keeps its row, in Archive. Decided in `_collect`, so every view
# agrees — and an absence of a task, never a filter.


def test_a_task_that_never_ran_vanishes_when_it_is_cancelled(client, tmp_path):
    """Deleting a scheduled message cancels its entry. With no session behind it
    there is no transcript and no history — nothing for a row to be about — and
    the row that used to survive was an empty shell sitting in Archive."""
    _seed_schedule([_entry("e1", "pull the news", T9, state=schedule.CANCELLED,
                           target=str(tmp_path))])
    assert _tasks(client) == []
    # And it is gone from the one view that could still reach it by key.
    assert client.get("/api/tasks/pending:e1/messages").status_code == 404


def test_a_never_run_skip_vanishes_too(client, tmp_path):
    """A skipped OCCURRENCE is the same fact by a different route — the loop's
    missed verdict rather than the user's cancel — and it ran exactly as much."""
    _seed_schedule([_entry("occ", "every morning", T9, state=schedule.MISSED,
                           template_id="tpl", target=str(tmp_path))])
    assert _tasks(client) == []


def test_a_pending_message_keeps_its_task_when_its_neighbour_is_cancelled(
        client, tmp_path):
    """The boundary that matters most: only when NOTHING is left to run does a
    task go. Cancelling one of two scheduled messages takes that one's row and
    leaves the upcoming one exactly where it was — each session-less message is
    its own task, so the cancel cannot reach past its own row."""
    _seed_schedule([
        _entry("e1", "pull the news", T9, state=schedule.CANCELLED,
               target=str(tmp_path)),
        _entry("e2", "pull the weather", T12, target=str(tmp_path)),
    ])
    tasks = _tasks(client)
    assert [t["key"] for t in tasks] == ["pending:e2"]
    assert tasks[0]["status"] == "upcoming"


def test_a_thread_with_anything_left_to_run_is_still_a_task(tmp_path):
    """The `all` over a task's entries, at the level it is written.

    Grouping gives a session-less task exactly ONE entry today (a message that
    names no session is asking for a fresh one, so it keys under its own
    `pending:` row — see `test_messages_with_no_session_stay_separate_tasks`),
    which means the HTTP cases above can only exercise the one-entry form. The
    rule is written over the whole thread anyway, because the two ways a thread
    earns its row must not depend on that: anything left to run, or anything that
    already ran."""
    def task(*entries):
        return {"key": "pending:e1", "session_id": "", "path": None,
                "entries": list(entries)}

    cancelled = _entry("e1", "gone", T9, state=schedule.CANCELLED)
    skipped = _entry("e2", "skipped", T9, state=schedule.MISSED,
                     template_id="tpl")
    assert tasks_mod._is_task(task(cancelled, skipped)) is False
    assert tasks_mod._is_task(task(cancelled)) is False
    # Anything left to run.
    assert tasks_mod._is_task(task(cancelled, _entry("e3", "soon", T12))) is True
    # Anything that already ran, even with the cancel newest.
    ran = _entry("e4", "went", T9, state=schedule.SENT, fired=T9, turn="ok")
    assert tasks_mod._is_task(task(ran, cancelled)) is True
    # A send that BROKE is news, not an absence: `error` keeps the row.
    broke = _entry("e5", "boom", T9, state=schedule.ERROR, error="gone")
    assert tasks_mod._is_task(task(broke)) is True
    # And a session keeps it whatever its entries say.
    named = dict(task(cancelled, skipped), session_id="sess-a")
    assert tasks_mod._is_task(named) is True


def test_a_session_keeps_its_row_with_every_entry_cancelled(client,
                                                            projects_dir):
    """A task that has run is a Claude session with a real transcript, and this
    app does not destroy transcripts (D306). Archive is the honest resting place
    for that one — the row stays, whatever happened to its entries.

    Its STATUS is what the transcript's own prompt says, not `archived`:
    cancelling a scheduled message files that message, and the turn it did not
    replace is still the newest thing in the thread with something to say."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([_entry("e1", "later", T12, state=schedule.CANCELLED,
                           claude_session_id="sess-a")])
    task = _by_key(client)["sess-a"]
    assert task["status"] == "done"
    assert task["messages"][0]["state"] == "cancelled"


def test_a_session_with_one_cancelled_and_one_pending_entry_is_upcoming(
        client, tmp_path):
    """Two messages scheduled into the same conversation, one of them deleted.
    The row stays and still reads `upcoming`, because the surviving message is
    the newest thing in the thread and it has not happened yet."""
    _seed_schedule([
        _entry("e1", "try that again", T9, session_id="not-yet",
               state=schedule.CANCELLED, target=str(tmp_path)),
        _entry("e2", "and then this", T12, session_id="not-yet",
               target=str(tmp_path)),
    ])
    tasks = _tasks(client)
    assert [t["key"] for t in tasks] == ["not-yet"]
    assert tasks[0]["status"] == "upcoming"
    assert tasks[0]["message_count"] == 2


def test_a_run_whose_transcript_is_missing_keeps_its_row(client, tmp_path):
    """It ran: `sent` says the body was handed to a session. The transcript may
    be seconds old or may have been moved, and the module's whole posture is that
    an unreadable transcript costs a fact and never the user's message."""
    _seed_schedule([_entry("e1", "pull the news", T9, state=schedule.SENT,
                           fired=T9, turn="ok", target=str(tmp_path))])
    tasks = _tasks(client)
    assert [t["key"] for t in tasks] == ["pending:e1"]
    assert tasks[0]["session_id"] == "", "no session named, and still a task"
    assert tasks[0]["message_count"] == 1


def test_a_dropped_task_keeps_its_number_allocated_and_unused(client, tmp_path,
                                                              state_dir):
    """Allocate once, never renumber — the store's rule, unchanged by this one.
    A dropped task's number stays where it is: nothing reclaims it, so the next
    task in the project takes the NEXT one, and an unskip that brings the entry
    back finds the row still called what the user saw."""
    _seed_schedule([_entry("e1", "pull the news", T9, target=str(tmp_path))])
    assert _tasks(client)[0]["task_id"] == "TASK-001"
    store = json.loads((state_dir / "task_ids.json").read_text())
    assert store["pending:e1"]["n"] == 1

    cancelled = _entry("e1", "pull the news", T9, state=schedule.CANCELLED,
                       target=str(tmp_path))
    _seed_schedule([cancelled])
    tasks_mod.reset_cache()
    assert _tasks(client) == []
    assert json.loads((state_dir / "task_ids.json").read_text()) == store, \
        "the record is not touched, let alone released"

    _seed_schedule([cancelled,
                    _entry("e2", "another thing", T12, target=str(tmp_path))])
    tasks_mod.reset_cache()
    rows = _tasks(client)
    assert [(t["key"], t["task_id"]) for t in rows] == [("pending:e2",
                                                        "TASK-002")]

    # And the dropped row keeps the number it was showing if it comes back.
    _seed_schedule([_entry("e1", "pull the news", T9, target=str(tmp_path)),
                    _entry("e2", "another thing", T12, target=str(tmp_path))])
    tasks_mod.reset_cache()
    back = {t["key"]: t["task_id"] for t in _tasks(client)}
    assert back == {"pending:e1": "TASK-001", "pending:e2": "TASK-002"}


# ---------------------------------------------------------------- the next run
# `next_run` / `next_run_entry`: the one fact about the FUTURE that a
# three-message window cannot be trusted to hold. The Board orders Upcoming by
# soonest-next-run and its Run now button fires the entry named here, so the two
# fields are the sort and the button agreeing.

T8 = "2026-08-16T08:00:00Z"
OCT = "2026-10-01T09:00:00Z"


def test_the_next_run_is_the_earliest_pending_even_outside_the_window(
        client, projects_dir):
    """`min(at)` over every PENDING entry, taken before the tail is cut.

    The window cannot answer this. Two typed prompts and next month's occurrence
    are the three newest by `at`, which is exactly the shape that used to bury the
    run that should go first: ascending by `at`, the 08:00 pending is the first of
    four and the tail keeps the last three."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("first run", T11, uuid="a1"),
        _user("second run", T12, uuid="a2"),
    ])
    _seed_schedule([
        _entry("e-overdue", "the run that is late", T8,
               claude_session_id="sess-a"),
        _entry("e-oct", "next month", OCT, claude_session_id="sess-a"),
    ])
    task = _by_key(client)["sess-a"]

    assert task["message_count"] == 4
    assert [m["entry_id"] for m in task["messages"]] == ["e-oct", "", ""], \
        "the overdue pending is not in the window at all"
    assert task["next_run"] == tasks_store.epoch(T8)
    assert task["next_run_entry"] == "e-overdue"
    # Which is the whole point: earlier than anything the row is carrying.
    assert task["next_run"] < min(m["at"] for m in task["messages"])


def test_the_next_run_is_zero_with_nothing_pending(client, projects_dir):
    """0 / "" rather than a missing key — the same shape every other absent time
    on the row takes, so the client reads one thing and not two."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([_entry("e1", "hi", T9, state=schedule.SENT, fired=T9,
                           turn="ok", claude_session_id="sess-a")])
    task = _by_key(client)["sess-a"]
    assert task["next_run"] == 0
    assert task["next_run_entry"] == ""
    assert task["next_run_repeats"] is False

    # And a task with no schedule anywhere near it reads the same way.
    _write_transcript(projects_dir, "sess-b", "/p", [_user("typed", T10)])
    tasks_mod.reset_cache()
    assert _by_key(client)["sess-b"]["next_run"] == 0


def test_only_pending_entries_name_the_next_run(client, projects_dir):
    """A message that already went, one that was cancelled and one that is
    mid-flight are not runs that are still to come. Only `pending` is."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([
        _entry("gone", "sent", T8, state=schedule.SENT, fired=T8, turn="ok",
               claude_session_id="sess-a"),
        _entry("dropped", "cancelled", T9, state=schedule.CANCELLED,
               claude_session_id="sess-a"),
        _entry("claimed", "already claimed", T10, state=schedule.SENDING,
               claude_session_id="sess-a"),
        _entry("tpl", "every morning", T10, state=schedule.RECURRING,
               repeats="0 9 * * *", claude_session_id="sess-a"),
        _entry("waiting", "the next one", T11, claude_session_id="sess-a"),
        _entry("later", "the one after", T12, claude_session_id="sess-a"),
    ])
    task = _by_key(client)["sess-a"]
    assert task["next_run"] == tasks_store.epoch(T11)
    assert task["next_run_entry"] == "waiting"
    # A one-off: no template behind it, so no repeat glyph.
    assert task["next_run_repeats"] is False


def test_a_recurring_occurrence_can_be_the_next_run(client, projects_dir):
    """The template never fires; its materialised occurrence is a pending entry
    like any other, and it is the run the lane is about."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([
        _entry("tpl", "every morning", T9, state=schedule.RECURRING,
               repeats="0 9 * * *", claude_session_id="sess-a"),
        _entry("occ", "every morning", T12, claude_session_id="sess-a",
               template_id="tpl"),
    ])
    task = _by_key(client)["sess-a"]
    assert task["next_run"] == tasks_store.epoch(T12)
    assert task["next_run_entry"] == "occ"
    # ...and the row says so: an occurrence carries its template's id, which is
    # what puts the repeat glyph on the chip (2026-09-11).
    assert task["next_run_repeats"] is True


def test_a_pending_entry_with_no_id_or_no_due_names_nothing(client,
                                                            projects_dir):
    """Both halves have to be real. An entry with no id cannot be FIRED, so
    naming it would put a card at the top of Upcoming whose button sends some
    other message — the lie the pair of fields exists to remove. An entry with no
    readable due time would claim the task runs next at the epoch."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([
        _entry("", "hand-edited: no id", T8, claude_session_id="sess-a"),
        _entry("no-due", "hand-edited: no due", "", claude_session_id="sess-a"),
        _entry("real", "the one that can run", T12, claude_session_id="sess-a"),
    ])
    task = _by_key(client)["sess-a"]
    assert task["next_run"] == tasks_store.epoch(T12)
    assert task["next_run_entry"] == "real"


def test_the_next_run_is_named_on_a_task_that_has_never_run(client, tmp_path):
    """The §5 row — a pending message with no session — is the commonest
    Upcoming card there is, and it must be sortable and runnable too."""
    _seed_schedule([
        _entry("e1", "pull the news", T12, target=str(tmp_path)),
        _entry("e2", "and this", T9, target=str(tmp_path)),
    ])
    rows = _by_key(client)
    assert rows["pending:e1"]["next_run"] == tasks_store.epoch(T12)
    assert rows["pending:e1"]["next_run_entry"] == "e1"
    assert rows["pending:e2"]["next_run_entry"] == "e2"


# --------------------------------------------------------------- the calendar


def _epoch(iso):
    return tasks_store.epoch(iso)


def _scheduled(client, frm, to):
    r = client.get("/api/tasks/scheduled", params={"from": frm, "to": to})
    assert r.status_code == 200, r.text
    return r.json()["items"]


DAY_START = _epoch("2026-08-16T00:00:00Z")
DAY_END = _epoch("2026-08-17T00:00:00Z")


def test_the_window_is_from_inclusive_and_to_exclusive(client, tmp_path):
    """The client sends local-midnight bounds because its columns are local
    days. A message at 23:59 on the last column has to survive; the one at the
    next midnight belongs to the next column."""
    _seed_schedule([
        _entry("at-from", "first", "2026-08-16T00:00:00Z", target=str(tmp_path)),
        _entry("late", "last minute", "2026-08-16T23:59:00Z",
               target=str(tmp_path)),
        _entry("at-to", "next day", "2026-08-17T00:00:00Z",
               target=str(tmp_path)),
    ])
    items = _scheduled(client, DAY_START, DAY_END)
    assert [i["message"]["body"] for i in items] == ["first", "last minute"]


def test_a_windowed_message_is_the_whole_task_message(client, tmp_path):
    """The same shape the listing returns — not a trimmed pair — and `kind` is
    present and "scheduled" so the client's own filter stays a no-op."""
    _seed_schedule([_entry("e1", "pull the news", "2026-08-16T09:00:00Z",
                           target=str(tmp_path), template_id="tpl")])
    item = _scheduled(client, DAY_START, DAY_END)[0]
    assert item["task_key"] == "pending:e1"
    assert set(item["message"]) == {
        "message_id", "kind", "body", "at", "ran_at", "state", "turn_at",
        "unread", "limited", "entry_id", "template_id", "turn", "anchor", "immediate",
        "queue_at"}
    assert item["message"]["kind"] == "scheduled"
    assert item["message"]["message_id"] == "MSG-001"
    assert item["message"]["entry_id"] == "e1"
    assert item["message"]["template_id"] == "tpl"
    assert item["message"]["at"] == _epoch("2026-08-16T09:00:00Z")


def test_the_window_carries_every_message_a_task_has_in_it(client,
                                                           projects_dir):
    """The regression this endpoint exists for: the listing's three-message
    tail under-draws a time axis, so an hourly message drew three chips instead
    of a day of them."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("start", T9,
                                                           uuid="u1")])
    entries = []
    for hour in range(40):
        due = _epoch("2026-08-16T00:00:00Z") + hour * 1800
        entries.append(_entry(
            f"e{hour}", f"run {hour}",
            __import__("datetime").datetime.fromtimestamp(
                due, __import__("datetime").timezone.utc).isoformat(),
            claude_session_id="sess-a", template_id="tpl"))
    _seed_schedule(entries)

    items = _scheduled(client, DAY_START, DAY_END)
    assert len(items) == 40
    assert all(i["task_key"] == "sess-a" for i in items)
    # And the ids still count from the bottom of the WHOLE thread — the typed
    # message at 09:00 takes its place in the middle of the run.
    assert items[0]["message"]["message_id"] == "MSG-001"
    assert items[-1]["message"]["message_id"] == "MSG-041"


def test_chat_messages_never_appear_on_the_calendar(client, projects_dir):
    """A typed message has no time the calendar could place it at."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("typed today", "2026-08-16T09:00:00Z", uuid="u1")])
    _seed_schedule([_entry("e1", "scheduled today", "2026-08-16T10:00:00Z",
                           claude_session_id="sess-a")])
    items = _scheduled(client, DAY_START, DAY_END)
    assert [i["message"]["body"] for i in items] == ["scheduled today"]


def test_a_fired_message_is_placed_at_the_time_it_was_scheduled_for(
        client, projects_dir):
    """`at` is the DUE time, always. The run supplies `ran_at`, and the join
    supplies the anchor — neither may move the chip."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("pull the news", "2026-08-16T09:05:00Z", uuid="u1")])
    _seed_schedule([_entry("e1", "pull the news", "2026-08-16T09:00:00Z",
                           state=schedule.SENT, fired="2026-08-16T09:05:00Z",
                           turn="ok", claude_session_id="sess-a")])
    item = _scheduled(client, DAY_START, DAY_END)[0]
    assert item["message"]["at"] == _epoch("2026-08-16T09:00:00Z")
    assert item["message"]["ran_at"] == _epoch("2026-08-16T09:05:00Z")
    assert item["message"]["state"] == "sent"
    assert item["message"]["anchor"] == "u1"


def test_a_caught_up_message_keeps_the_day_it_was_scheduled_for(
        client, projects_dir):
    """The user-reported bug, at the size it actually happens.

    A message scheduled for the 14th, run on the 16th because the app was shut
    over the weekend, must stay in the 14th's column — catch-up is unbounded, so
    this is the ordinary outcome and not an edge case. `at` said the 16th and the
    chip jumped to today; now `at` says the 14th and `ran_at` says the 16th."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("pull the news", "2026-08-16T09:05:00Z", uuid="u1")])
    _seed_schedule([_entry("e1", "pull the news", "2026-08-14T09:00:00Z",
                           state=schedule.SENT, fired="2026-08-16T09:04:00Z",
                           turn="ok", claude_session_id="sess-a")])

    # The 16th's column does not draw it…
    assert _scheduled(client, DAY_START, DAY_END) == []
    # …the 14th's does.
    day14 = _epoch("2026-08-14T00:00:00Z")
    item = _scheduled(client, day14, day14 + 86400)[0]
    assert item["message"]["at"] == _epoch("2026-08-14T09:00:00Z")
    # `ran_at` is the TRANSCRIPT's time, not the `fired` claim stamp: the
    # session's own record of the prompt is the most accurate answer there is.
    assert item["message"]["ran_at"] == _epoch("2026-08-16T09:05:00Z")
    assert item["message"]["anchor"] == "u1", "the join still found its prompt"


def test_an_unrun_message_has_not_run(client, tmp_path):
    """`ran_at` is 0 for anything that has not happened, which is what makes it
    readable as a fact rather than as a guess at one."""
    _seed_schedule([_entry("e1", "later", "2026-08-16T09:00:00Z",
                           target=str(tmp_path))])
    item = _scheduled(client, DAY_START, DAY_END)[0]
    assert item["message"]["at"] == _epoch("2026-08-16T09:00:00Z")
    assert item["message"]["ran_at"] == 0.0


def test_the_join_still_picks_the_nearest_prompt_for_each_run(client,
                                                              projects_dir):
    """The anchor match is unchanged — it still needs the distance heuristic to
    tell N identical daily prompts apart, and each run must take its OWN. Only
    what the match writes changed: `ran_at`, never `at`."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("daily news", "2026-08-14T09:02:00Z", uuid="day14"),
        _user("daily news", "2026-08-15T09:03:00Z", uuid="day15"),
        _user("daily news", "2026-08-16T09:01:00Z", uuid="day16"),
    ])
    _seed_schedule([
        _entry(f"e{d}", "daily news", f"2026-08-{d}T09:00:00Z",
               state=schedule.SENT, fired=f"2026-08-{d}T09:00:30Z", turn="ok",
               claude_session_id="sess-a", template_id="tpl")
        for d in (14, 15, 16)
    ])

    r = client.get("/api/tasks/sess-a/messages")
    messages = list(reversed(r.json()["messages"]))  # oldest first
    assert [m["anchor"] for m in messages] == ["day14", "day15", "day16"]
    assert [m["at"] for m in messages] == [
        _epoch("2026-08-14T09:00:00Z"), _epoch("2026-08-15T09:00:00Z"),
        _epoch("2026-08-16T09:00:00Z")]
    assert [m["ran_at"] for m in messages] == [
        _epoch("2026-08-14T09:02:00Z"), _epoch("2026-08-15T09:03:00Z"),
        _epoch("2026-08-16T09:01:00Z")]


def test_a_typed_message_ran_when_it_was_typed(client, projects_dir):
    """A chat message has no gap for the two stamps to disagree across."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("hello", T9, uuid="u1")])
    message = _tasks(client)[0]["messages"][0]
    assert message["kind"] == "chat"
    assert message["at"] == _epoch(T9)
    assert message["ran_at"] == _epoch(T9)


def test_an_empty_window_is_an_empty_list(client, tmp_path):
    _seed_schedule([_entry("e1", "later", "2026-09-01T09:00:00Z",
                           target=str(tmp_path))])
    assert _scheduled(client, DAY_START, DAY_END) == []
    # An inverted window is a question with an empty answer, not an error: the
    # calendar can ask for one while it is still settling on its bounds.
    assert _scheduled(client, DAY_END, DAY_START) == []


def test_the_window_is_cached_but_notices_a_change(client, tmp_path):
    _seed_schedule([_entry("e1", "one", "2026-08-16T09:00:00Z",
                           target=str(tmp_path))])
    assert len(_scheduled(client, DAY_START, DAY_END)) == 1
    _seed_schedule([
        _entry("e1", "one", "2026-08-16T09:00:00Z", target=str(tmp_path)),
        _entry("e2", "two", "2026-08-16T10:00:00Z", target=str(tmp_path))])
    assert len(_scheduled(client, DAY_START, DAY_END)) == 2


def test_a_recurring_template_is_not_drawn(client, tmp_path):
    """A template never fires; its materialised occurrence is what the calendar
    has to place."""
    _seed_schedule([
        _entry("tpl", "every morning", "2026-08-16T09:00:00Z",
               state=schedule.RECURRING, repeats="0 9 * * *",
               target=str(tmp_path)),
        _entry("occ", "every morning", "2026-08-16T09:00:00Z",
               template_id="tpl", target=str(tmp_path)),
    ])
    items = _scheduled(client, DAY_START, DAY_END)
    assert [i["message"]["entry_id"] for i in items] == ["occ"]


def test_a_never_run_message_that_was_cancelled_draws_no_chip(client, tmp_path):
    """The window reads the same collection the listing does, so the two cannot
    disagree: a chip for a task the listing no longer contains would point at a
    row that is not there."""
    _seed_schedule([
        _entry("gone", "deleted", "2026-08-16T09:00:00Z",
               state=schedule.CANCELLED, target=str(tmp_path)),
        _entry("kept", "still here", "2026-08-16T10:00:00Z",
               target=str(tmp_path)),
    ])
    items = _scheduled(client, DAY_START, DAY_END)
    assert [i["message"]["entry_id"] for i in items] == ["kept"]
    assert [t["key"] for t in _tasks(client)] == ["pending:kept"]


# ----------------------------------------------------------------- the status
# The derivation, in the order `_status` applies it: anything running wins,
# archived is a filing state that cascades onto the messages, otherwise the
# newest message with something to say speaks, and a task with nothing to say is
# Upcoming.


@pytest.mark.parametrize("fields,expected", [
    # A message with nothing to say yet leaves the run BEFORE it speaking — the
    # transcript's own prompt, which ran. See the recurring case below for why
    # that is the whole point rather than an accident.
    ({}, "done"),
    ({"state": schedule.SENDING}, "in_progress"),
    ({"state": schedule.SENT, "turn": "ok", "fired": T12}, "done"),
    ({"state": schedule.MISSED}, "done"),
    # Cancelled is filed away, so the message under it speaks again.
    ({"state": schedule.CANCELLED}, "done"),
    ({"state": schedule.ERROR, "error": "target vanished"}, "blocked"),
    ({"state": schedule.SENT, "turn": "failed", "fired": T12}, "blocked"),
    ({"state": schedule.SENT, "turn": "unknown", "fired": T12}, "blocked"),
])
def test_the_newest_message_with_a_verdict_speaks(client, projects_dir, fields,
                                                  expected):
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([_entry("e1", "later", T12, claude_session_id="sess-a",
                           **fields)])
    assert _by_key(client)["sess-a"]["status"] == expected


def test_a_task_that_has_never_run_is_upcoming(client, tmp_path):
    """Upcoming means "no output yet" and nothing else: a promise is not a
    verdict, so a task holding only pending messages has nothing to report."""
    _seed_schedule([_entry("e1", "tomorrow", T12, target=str(tmp_path))])
    assert _tasks(client)[0]["status"] == "upcoming"


def test_archiving_yields_to_a_turn_that_is_still_running(client, projects_dir,
                                                          state_dir):
    """Filing something does not stop it.

    `archived` is a timeless decision and it is honoured for as long as nothing
    is happening — but while a turn is genuinely in flight, a row that reads
    `archived` is a lie the reader can watch: the work is happening, in that
    conversation, now. Running is the one fact on this page that is about the
    present, so for as long as it is true it outranks a decision about where the
    task belongs afterwards.

    Seeded through the SCHEDULER's half of "running" (a send with no verdict —
    `_busy_sessions`) rather than transcript liveness, because that is the half
    a scheduled task actually trips: a turn thinking through a long tool call
    appends nothing and reads as not live."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([_entry("e1", "x", T12, state=schedule.SENT, fired=T12,
                           turn="", claude_session_id="sess-a")])
    (state_dir / "triage.json").write_text(
        json.dumps({"sess-a": {"status": "archived"}}))

    task = _by_key(client)["sess-a"]
    assert task["live"] is False, "the scheduler's claim is the guard here"
    assert task["status"] == "in_progress"


def test_the_archive_is_kept_and_comes_back_when_the_turn_ends(client,
                                                               projects_dir,
                                                               state_dir):
    """The other half of the promise above: the record is never touched.

    The exception is a display rule for the duration of a run, not a quiet
    undo of the user's filing — the same entry with a verdict on it reads
    `archived` again, off the very record the running task ignored."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([_entry("e1", "x", T12, state=schedule.SENT, fired=T12,
                           turn="ok", claude_session_id="sess-a")])
    (state_dir / "triage.json").write_text(
        json.dumps({"sess-a": {"status": "archived"}}))
    assert _by_key(client)["sess-a"]["status"] == "archived"

    rec = json.loads((state_dir / "triage.json").read_text())["sess-a"]
    assert rec["status"] == "archived", "nothing here rewrites the filing"


# -- the way out of Archive is activity ----------------------------------------
# There is no unarchive control anywhere — the lane is drag-locked and the row
# draws no button — so a message typed into an archived conversation IS the
# door, and it has to be a real one. These two tests are the pair that keeps
# that from swallowing the cascade's own promise.


def _filed_now(state_dir, session_id="sess-a", at=None):
    """An archive record with a STAMP, which is what every filing this app
    writes carries (`claude_sessions.write_triage`) and what the revival rule
    measures a message against."""
    (state_dir / "triage.json").write_text(json.dumps(
        {session_id: {"status": "archived",
                      "at": str(time.time() if at is None else at)}}))


def test_a_message_that_arrives_after_the_filing_revives_the_task(
        client, projects_dir, state_dir):
    """New work in a task somebody had finished with. The filing is stale, so it
    goes — from disk, not just from this response: leaving it there would put
    the task back in Archive the moment the conversation went quiet again."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([_entry("e1", "x", T9, state=schedule.SENT, fired=T9,
                           turn="ok", claude_session_id="sess-a")])
    _filed_now(state_dir, at=time.time() - 60)
    assert _by_key(client)["sess-a"]["status"] == "archived"

    # ...and then someone types into that conversation.
    later = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 1))
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("hi", T9, uuid="u1"), _user("actually, one more thing", later,
                                          uuid="u2")])
    tasks_mod.reset_cache()

    # In Progress, not Done: the transcript was just written to, so the session
    # is live and rule 1 answers first. The point is that it is not `archived`
    # any more and will settle into its derived lane when the turn ends.
    task = _by_key(client)["sess-a"]
    assert task["live"] is True
    assert task["status"] == "in_progress"
    rec = json.loads((state_dir / "triage.json").read_text()).get("sess-a", {})
    assert "status" not in rec, "the filing is dropped, not merely outvoted"


def test_the_record_survives_everything_but_the_status(client, projects_dir,
                                                       state_dir):
    """A note or a read mark on that session is somebody else's data and
    outlives the status the Board put on it."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    (state_dir / "triage.json").write_text(json.dumps(
        {"sess-a": {"status": "archived", "at": "1.0", "note": "keep me"}}))
    _by_key(client)

    rec = json.loads((state_dir / "triage.json").read_text())["sess-a"]
    assert rec == {"note": "keep me"}


def test_a_run_already_in_flight_when_it_was_filed_does_not_revive_it(
        client, projects_dir, state_dir):
    """The distinction the whole rule turns on.

    That run started BEFORE the filing, so it is not new work — it is the work
    the user archived on top of. The cascade's promise stands unchanged: it
    keeps going, the card reads In Progress while it does, and the task settles
    back into Archive the moment it ends, off the very record it ignored."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([_entry("e1", "x", T9, state=schedule.SENT, fired=T9,
                           turn="", claude_session_id="sess-a")])
    _filed_now(state_dir)  # stamped NOW: the run above happened long before it
    assert _by_key(client)["sess-a"]["status"] == "in_progress"
    rec = json.loads((state_dir / "triage.json").read_text())["sess-a"]
    assert rec["status"] == "archived", "yielding is not un-filing"

    # The turn ends. Same entry, now with a verdict — and the task goes back.
    _seed_schedule([_entry("e1", "x", T9, state=schedule.SENT, fired=T9,
                           turn="ok", claude_session_id="sess-a")])
    tasks_mod.reset_cache()
    assert _by_key(client)["sess-a"]["status"] == "archived"


def test_an_unstamped_filing_revives_on_nothing(client, projects_dir,
                                                state_dir):
    """A filing that does not say WHEN cannot be shown to have been overtaken.
    The sessions Inbox's own `set_triage.py` stamps nothing, and reading those
    as older-than-everything would revive every archive it has ever written on
    the next poll."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    (state_dir / "triage.json").write_text(
        json.dumps({"sess-a": {"status": "archived"}}))
    assert _by_key(client)["sess-a"]["status"] == "archived"


def test_a_session_with_nothing_in_it_at_all_is_over_not_upcoming(
        client, projects_dir):
    """UPCOMING NEEDS SOMETHING COMING, and this is the row that proved it.

    A session whose transcript surfaces no prompt — one that ran only a slash
    command, whose envelope `strip_machinery` drops — has no output AND nothing
    scheduled. Filing it under Upcoming put a card in the lane that cannot do
    the one thing the lane is for: the drag into In Progress fires a pending
    message and there is none, so `dropLanes` refused it and an Upcoming card
    became undraggable. On one real machine every card in the lane was this
    shape — nine of them, `/clear` and `/making-a-release` and `/mcp`.
    """
    _write_transcript(projects_dir, "sess-a", "/p", [_assistant("done", T9)])
    task = _by_key(client)["sess-a"]
    assert task["message_count"] == 0, "the shape under test: nothing in it"
    assert task["status"] == "done"


def test_a_task_with_a_run_still_coming_is_upcoming_whatever_else_it_holds(
        client, projects_dir):
    """The other side: one message still waiting is enough, and it is what makes
    every card in Upcoming runnable."""
    _write_transcript(projects_dir, "sess-a", "/p", [])
    _seed_schedule([_entry("e1", "tomorrow", T12, claude_session_id="sess-a")])
    task = _by_key(client)["sess-a"]
    assert task["status"] == "upcoming"
    # And the row carries what the drag needs to fire.
    assert task["messages"][0]["state"] == schedule.PENDING
    assert task["messages"][0]["entry_id"] == "e1"


def test_a_finished_run_with_the_next_one_booked_sits_in_done(client,
                                                              projects_dir):
    """THE RECURRING CASE, and the reason a pending message says nothing.

    A daily job that ran this morning and is due again tomorrow has OUTPUT in
    it that nobody has read. Reading the status off the newest message filed it
    under Upcoming — the lane a person scans for what has not happened yet —
    and the run they actually have to look at was hidden behind tomorrow's
    promise. The next run is still named on the row (`next_run`), which is what
    the chip beside the title shows."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("pull the news", T9, uuid="a1")])
    _seed_schedule([
        _entry("e1", "pull the news", T9, state=schedule.SENT, fired=T9,
               turn="ok", template_id="tpl", claude_session_id="sess-a"),
        _entry("e2", "pull the news", T12, template_id="tpl",
               session_id="sess-a"),
    ])
    task = _by_key(client)["sess-a"]
    assert task["status"] == "done"
    assert task["next_run_entry"] == "e2", "the run ahead is still named"


def test_a_run_in_flight_beats_a_newer_message_that_is_only_a_promise(
        client, projects_dir):
    """Activity beats recency. The newest message is next week's occurrence;
    the one under it is still going, and that is what the task IS doing."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("go", T9)])
    _seed_schedule([
        _entry("e1", "go", T9, state=schedule.SENDING, template_id="tpl",
               claude_session_id="sess-a"),
        _entry("e2", "go", T12, template_id="tpl", session_id="sess-a"),
    ])
    assert _by_key(client)["sess-a"]["status"] == "in_progress"


def test_a_send_the_scheduler_is_still_waiting_on_reads_as_running(
        client, projects_dir):
    """The transcript is not live — a turn thinking through a long tool call
    appends nothing for minutes — but the store still has the send in flight.

    The RENDERED turn is now the guard as well, and that is the change: it used
    to fold liveness in and write `idle` here, which `_message_verdict` then
    read as a finished run, so the board could file a task Done while the queue
    card was still showing it thinking. `turn` is written once, when the turn
    ends, so `sent` with no turn is a running turn — `busy_sessions` and the
    message now AGREE rather than one covering for the other."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([_entry("e1", "x", T12, state=schedule.SENT, fired=T12,
                           turn="", claude_session_id="sess-a")])
    task = _by_key(client)["sess-a"]
    assert task["live"] is False
    assert task["messages"][0]["turn"] == ""
    assert task["status"] == "in_progress"


def _near_now(offset_sec: float) -> str:
    """A transcript/schedule timestamp measured from NOW — the shape the
    liveness tests below need, since the 45-second window is against the real
    clock and the fixed T9..T12 stamps are years cold by construction."""
    return time.strftime("%Y-%m-%dT%H:%M:%SZ",
                         time.gmtime(time.time() + offset_sec))


def test_a_chat_that_only_ever_annotated_still_has_a_status(
        client, projects_dir, state_dir):
    """THE WHOLE BUG, END TO END (Akshil, 2026-09-18). Comment on the app, hit
    Send without typing: the chat vanished from this page, and where it did
    appear it read `done` with a turn still running.

    Status is DERIVED from the messages (`_status`: `if messages and
    (_running_now(...) ...)`), so both halves were the same fault — no messages
    meant nothing to derive from and the fallthrough is `done`. This asserts the
    derivation is whole again: the messages are here, and the status follows the
    RUN rather than the emptiness."""
    _already_using(state_dir)
    _write_transcript(projects_dir, "sess-live", "/p", [
        # (i) annotations with nothing typed anywhere, and (ii) the screenshot
        # on its own — the two sends that had no body at all.
        _user(records.prefixed(records.APP_STATE, records.PANE_SHOT,
                               records.ANNOTATION_TAGGED), _near_now(-40),
              uuid="u1"),
        _user(records.prefixed(records.APP_STATE, records.PANE_SHOT),
              _near_now(-30), uuid="u2"),
        # …and a tail that says the turn is still going.
        _assistant("still building it", _near_now(-3)),
    ])
    task = _by_key(client)["sess-live"]
    assert task["message_count"] == 2, "a wordless send is still a send"
    assert [m["body"] for m in task["messages"]] == [
        "pane screenshot", records.ANNOTATION_TAGGED_NOTES]
    assert task["live"] is True
    assert task["status"] == "in_progress", "not `done` while it is running"


def test_the_same_chat_reads_done_once_the_run_has_stopped(
        client, projects_dir, state_dir):
    """The other side of the derivation, and the reason `done` was never a safe
    fallback to leave in place: it is the RIGHT answer here, and it has to be
    reached by the messages agreeing rather than by there being none."""
    _already_using(state_dir)
    _write_transcript(projects_dir, "sess-cold", "/p", [
        _user(records.prefixed(records.APP_STATE, records.PANE_SHOT,
                               records.ANNOTATION_TAGGED), T9, uuid="u1"),
        _user(records.prefixed(records.APP_STATE, records.PANE_SHOT), T10,
              uuid="u2"),
        _assistant("all done", T11),
    ])
    task = _by_key(client)["sess-cold"]
    assert task["message_count"] == 2
    assert task["live"] is False
    assert task["status"] == "done"


# ---- the run settings a task carries (Akshil, 2026-09-18) --------------------
#
# "When we change model and effort from the new task modal it doesn't get
# reflected" — and the surface was the SIDE PEEK, whose composer pills showed
# something else entirely. They showed `agent._defaults`: the model last used in
# that FOLDER, scanned off its newest transcripts, which is the right answer for
# a chat opened on a folder and the wrong one for a task that was set up with a
# model of its own.
#
# The peek could not have shown the task's model, because the row it is drawn
# from did not carry one. It does now — and the entry's value is the truth
# rather than a second opinion about it: `schedule._send` passes exactly
# `entry["model"]` / `entry["effort"]` to `spawn_helper`, which passes them to
# `claude --model` / `--effort`. Stored IS what the run uses.


def test_a_task_carries_the_model_and_effort_its_runs_use(client, projects_dir):
    """The two fields the New task card set, on the row every surface reads."""
    _seed_schedule([_entry("e1", "nightly sweep", T12,
                           model="opus", effort="max")])
    task = _tasks(client)[0]
    assert task["model"] == "opus"
    assert task["effort"] == "max"


def test_a_task_booked_under_the_retired_pinned_Fable_id_says_fable(
        client, projects_dir):
    """BACKWARD COMPATIBILITY. The pickers offered "claude-fable-5-1" beside the
    alias naming the same model until 2026-09-18; only "fable" is left. Entries
    booked under the old id are not going anywhere, and the row is what the side
    peek's composer OPENS on — a value no picker lists any more opens a blank
    pill. So the row says the word the menus now use.

    Display only: `schedule._send` still hands `entry["model"]` to `--model`
    verbatim, and the CLI takes the full id exactly as it always did."""
    _seed_schedule([_entry("e1", "nightly sweep", T12,
                           model="claude-fable-5-1", effort="max")])
    task = _tasks(client)[0]
    assert task["model"] == "fable"
    assert task["effort"] == "max"


def test_a_task_that_chose_neither_says_nothing_about_them(client, projects_dir):
    """"" IS THE ANSWER, and it is the load-bearing one: it means "this task has
    no opinion", which is what lets the chat's own detection keep speaking for
    every conversation that never went through the New task card. A row that
    invented "sonnet" here would pin every hand-typed chat to a model nobody
    chose."""
    _seed_schedule([_entry("e1", "no opinion", T12)])
    assert [_tasks(client)[0][k] for k in ("model", "effort")] == ["", ""]


def test_a_plain_chat_has_no_run_settings_either(client, projects_dir):
    """No schedule anywhere near it — a session the user typed into. Same
    answer, for the same reason."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hello", T9)])
    assert [_tasks(client)[0][k] for k in ("model", "effort")] == ["", ""]


def test_the_newest_entry_that_named_one_speaks(client, projects_dir):
    """A task is a THREAD, and a thread can hold several scheduled messages. The
    newest that names a setting is the one a reader is about to act on, which is
    the same rule `_description` takes over the same list — and it is asked per
    FIELD, so an entry that pinned only the effort does not wipe the model an
    earlier one pinned."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("go", T9)])
    _seed_schedule([
        _entry("e1", "first", T9, state=schedule.SENT, fired=T9,
               claude_session_id="sess-a", model="opus", effort="low"),
        _entry("e2", "second", T12, claude_session_id="sess-a", effort="max"),
    ])
    task = _by_key(client)["sess-a"]
    assert task["model"] == "opus", "the newest entry that named one"
    assert task["effort"] == "max", "…asked per field"


# ---- the conversation's OWN record, above the entry's ------------------------
#
# The entry is the truth only until the first run. After it the conversation has
# one of its own — what `agent._start`/`_send` actually launched with, and what
# the reader's pill last said — and THAT is what every door has to read, or a
# pill moved mid-chat is undone by the next open.
#
# It is also what closes the window the report lived in: a task whose session
# existed but whose transcript had not been written yet had nothing to detect
# from, and detection answered with the newest OTHER chat in the folder
# (fable/max, for a task created with haiku/low — Akshil, 2026-09-18).


def test_the_chats_own_record_outranks_the_entry(client, projects_dir):
    """A reader who moved a pill has changed the CHAT, not the task's booked
    messages — so the row follows them."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("go", T9)])
    _seed_schedule([_entry("e1", "nightly", T12, claude_session_id="sess-a",
                           model="opus", effort="max")])
    assert [_by_key(client)["sess-a"][k] for k in ("model", "effort")] \
        == ["opus", "max"]
    tasks_store.record_settings("sess-a", "haiku", "low")
    assert [_by_key(client)["sess-a"][k] for k in ("model", "effort")] \
        == ["haiku", "low"]


def test_a_record_of_one_field_leaves_the_other_to_the_entry(client, projects_dir):
    """Per field, the same rule the entries themselves are read by: recording an
    effort must not wipe the model the task was set up with."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("go", T9)])
    _seed_schedule([_entry("e1", "nightly", T12, claude_session_id="sess-a",
                           model="opus", effort="max")])
    tasks_store.record_settings("sess-a", effort="low")
    assert [_by_key(client)["sess-a"][k] for k in ("model", "effort")] \
        == ["opus", "low"]


def test_a_pill_pick_is_written_for_the_conversation(client, projects_dir):
    """The endpoint the composer posts to on every pick. The param it also sets
    dies with the address bar; this is the half that survives the next open."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("go", T9)])
    r = client.post("/api/tasks/settings", headers={"X-Fused": "1"},
                    json={"session_id": "sess-a", "model": "haiku",
                          "effort": "low"})
    assert r.status_code == 200, r.text
    assert r.json() == {"ok": True, "model": "haiku", "effort": "low", "backend": "",
                         "permission": ""}
    assert [_by_key(client)["sess-a"][k] for k in ("model", "effort")] \
        == ["haiku", "low"]


def test_picking_one_pill_never_erases_the_other(client, projects_dir):
    """Two pills, two requests, one record. An absent field is "not saying",
    never "nothing" — the spawn path writes both and a pick writes one."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("go", T9)])
    client.post("/api/tasks/settings", headers={"X-Fused": "1"},
                json={"session_id": "sess-a", "model": "haiku", "effort": "low"})
    r = client.post("/api/tasks/settings", headers={"X-Fused": "1"},
                    json={"session_id": "sess-a", "effort": "max"})
    assert r.json() == {"ok": True, "model": "haiku", "effort": "max", "backend": "",
                         "permission": ""}


# ---- READING the record, without the subprocess (Akshil, 2026-09-19) --------
#
# "It takes some time to load in these model and effort … when I come to the
# page after 2-3 seconds it flips, same when I reload." The composer learned the
# record off the agent's `defaults` action — a POST /api/run that spawns agent.py
# and scans a transcript tail — so the pills painted a constant first and swapped
# it seconds later. The record is one JSON file this process already reads on
# every listing; this door hands it over in milliseconds so the pills can WAIT
# for it instead of guessing ahead of it.


def test_the_record_can_be_read_back_without_spawning_anything(
        client, projects_dir):
    """The fast half of the composer's ranking. Same file the POST writes, same
    answer the listing derives its row from — one GET away."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("go", T9)])
    tasks_store.record_settings("sess-a", "haiku", "low")
    r = client.get("/api/tasks/settings", params={"session_id": "sess-a"})
    assert r.status_code == 200, r.text
    assert r.json() == {"model": "haiku", "effort": "low", "backend": "",
                        "permission": ""}


def test_reading_a_record_under_the_retired_pinned_Fable_id_says_fable(client):
    """Folded on the way out exactly as the ROW is (`_display_model`): a chat
    recorded under "claude-fable-5-1" opens on the Fable the picker offers, not
    on a blank pill. Display only — what the CLI is handed is untouched."""
    tasks_store.record_settings("sess-a", "claude-fable-5-1", "max")
    r = client.get("/api/tasks/settings", params={"session_id": "sess-a"})
    assert r.json() == {"model": "fable", "effort": "max", "backend": "",
                        "permission": ""}


def test_a_session_with_nothing_recorded_reads_as_no_opinion(client):
    """"" FOR BOTH, and not a 404: "no record" is the load-bearing answer — it
    is what leaves detection and the composer's own constants speaking, and a
    conversation that never existed says the same thing as one that never
    chose."""
    r = client.get("/api/tasks/settings", params={"session_id": "no-such"})
    assert r.status_code == 200
    assert r.json() == {"model": "", "effort": "", "backend": "",
                        "permission": ""}


def test_a_record_of_one_field_reads_back_as_one_field(client):
    """Per field here too: a chat that recorded only an effort must not be told
    its model is "", it must be told nothing about its model — which is the same
    string, and the composer's next rank down is what fills it."""
    tasks_store.record_settings("sess-a", effort="low")
    assert client.get("/api/tasks/settings",
                      params={"session_id": "sess-a"}).json() \
        == {"model": "", "effort": "low", "backend": "", "permission": ""}


def test_the_read_refuses_the_same_ids_the_write_does(client):
    """One validator behind both doors (`_settings_session_id`): an id no reader
    would ever look up is not a question this endpoint answers, and a caller
    that asked with one has a bug rather than an empty record."""
    for sid in ("", "../../etc/passwd", ".hidden", "a/b", "a\\b", "d:x", ".",
                ".."):
        r = client.get("/api/tasks/settings", params={"session_id": sid})
        assert r.status_code == 400, sid
    assert client.get("/api/tasks/settings",
                      params={"session_id": "sess-ok.1_2"}).status_code == 200


def test_the_settings_endpoint_refuses_words_it_does_not_know(client, projects_dir):
    """A 400 rather than a silent fallback: a caller that asked for an effort
    this build has no name for has been answered with a different session, which
    is worse than being told no. The MODEL is not list-checked — the composer
    offers pinned ids no Python vocabulary here carries — so its shape is."""
    bad = [{"session_id": "sess-a", "effort": "turbo"},
           {"session_id": "sess-a", "model": "../../etc/passwd"},
           {"session_id": "", "model": "haiku"},
           {"session_id": "sess-a"}]
    for body in bad:
        assert client.post("/api/tasks/settings", headers={"X-Fused": "1"}, json=body).status_code == 400, body


def test_the_settings_endpoint_refuses_an_id_no_reader_would_look_up(client):
    """`agent._defaults` refuses ids with separators or a leading dot before it
    reads anything; a record filed under one would never be read back, only
    carried by every listing. Same shape the running-mark endpoint demands."""
    for sid in ("../../etc/passwd", ".hidden", "a/b", "a\\b", "d:x", ".", ".."):
        r = client.post("/api/tasks/settings", headers={"X-Fused": "1"},
                        json={"session_id": sid, "model": "haiku"})
        assert r.status_code == 400, sid
    assert client.post("/api/tasks/settings", headers={"X-Fused": "1"},
                       json={"session_id": "sess-ok.1_2", "model": "haiku"}
                       ).status_code == 200



def test_a_record_for_a_chat_that_is_not_a_task_bothers_nobody(client, projects_dir):
    """Most conversations are not tasks, and the record is keyed by SESSION.
    Writing one must not mint a row, and must not fail."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("go", T9)])
    before = {t["key"] for t in _tasks(client)}
    assert client.post("/api/tasks/settings", headers={"X-Fused": "1"},
                       json={"session_id": "no-such-session",
                             "model": "haiku"}).status_code == 200
    assert {t["key"] for t in _tasks(client)} == before


def test_a_freshly_resolved_turn_outvotes_the_transcripts_liveness(
        client, projects_dir):
    """The popover/tasks-page split, closed on the server's side.

    A scheduled run's closing records are the last thing written to the
    transcript, so for the whole 45-second window after the verdict landed the
    tail still read as "live" — and the row said In Progress while the queue
    card in the corner had said finished within seconds of the result row. The
    turn has SPOKEN; its own obituary is not a pulse (Akshil, 2026-08-19: "if
    finished in one, finished in the other")."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("go", _near_now(-30), uuid="u1"),
        _assistant("all done", _near_now(-5)),
    ])
    _seed_schedule([_entry("e1", "go", _near_now(-30), state=schedule.SENT,
                           fired=_near_now(-30), turn="ok",
                           claude_session_id="sess-a")])
    task = _by_key(client)["sess-a"]
    assert task["live"] is False, "the echo is set aside, not just outvoted"
    assert task["status"] == "done"


def test_a_failed_verdict_outvotes_liveness_the_same_way(client, projects_dir):
    """Failed resolves a turn exactly as done does — the corner card flips to
    the error row at once, and the task must land in Failed with it rather than
    idling in In Progress for the rest of the window."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("go", _near_now(-30), uuid="u1"),
        _api_error("API Error: Can't reach the API server", _near_now(-5)),
    ])
    _seed_schedule([_entry("e1", "go", _near_now(-30), state=schedule.SENT,
                           fired=_near_now(-30), turn="failed",
                           claude_session_id="sess-a")])
    task = _by_key(client)["sess-a"]
    assert task["status"] == "blocked"
    assert task["live"] is False


def test_a_failed_verdict_over_an_answered_turn_reads_done(client, projects_dir):
    """"Even when my task is done it shows blocked" (Akshil, 2026-11-23). The
    watcher said `failed`, but the transcript the chat draws ends on an ANSWER
    and no error row — nothing on screen says why it would be blocked, so it is
    not."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("go", _near_now(-30), uuid="u1"),
        _assistant("all done", _near_now(-5)),
    ])
    _seed_schedule([_entry("e1", "go", _near_now(-30), state=schedule.SENT,
                           fired=_near_now(-30), turn="failed",
                           claude_session_id="sess-a")])
    task = _by_key(client)["sess-a"]
    assert task["status"] == "done"
    assert task["failed"] is False
    assert task["blocked_reason"] == ""


def test_a_new_turn_after_the_resolved_run_still_reads_as_running(
        client, projects_dir):
    """The guard on the rule above: only the resolved run's own echo is set
    aside. A prompt the user types AFTER it is a chat message with a newer
    `ran_at`, so the transcript's liveness is attesting genuinely new work and
    keeps its vote — the task stays In Progress."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("go", _near_now(-30), uuid="u1"),
        _user("one more thing", _near_now(-3), uuid="u2"),
    ])
    _seed_schedule([_entry("e1", "go", _near_now(-30), state=schedule.SENT,
                           fired=_near_now(-30), turn="ok",
                           claude_session_id="sess-a")])
    task = _by_key(client)["sess-a"]
    assert task["live"] is True
    assert task["status"] == "in_progress"


def test_transcript_activity_after_the_verdict_restores_the_pulse(
        client, projects_dir):
    """TASK-001 (Akshil, 2026-08-19): a task wore the green Done ring while
    Claude was visibly mid-build in its session. The run's verdict had landed
    (`turn: ok`, stamped `turn_at`) but the session KEPT WORKING — follow-up
    turns and background work append real transcript records without adding a
    single new prompt, so nothing on the chat side of the thread ever outdates
    the verdict and the transcript's vote stayed suppressed for as long as the
    work ran. The verdict may only silence its own echo: a tail meaningfully
    newer than the moment the turn resolved is NEW work, and the task is In
    Progress."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("go", _near_now(-40), uuid="u1"),
        _assistant("first turn done", _near_now(-32)),
        _assistant("still building the app", _near_now(-3)),
    ])
    _seed_schedule([_entry("e1", "go", _near_now(-40), state=schedule.SENT,
                           fired=_near_now(-40), turn="ok",
                           turn_at=_near_now(-30),
                           claude_session_id="sess-a")])
    task = _by_key(client)["sess-a"]
    assert task["live"] is True
    assert task["status"] == "in_progress"


def test_a_stamped_verdicts_own_echo_is_still_set_aside(client, projects_dir):
    """The rule above must not reopen the split it was cut from: a tail whose
    freshness IS the finished turn's closing records — written in the same
    breath as the verdict — is the echo, and the task is done the moment the
    corner card says so."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("go", _near_now(-30), uuid="u1"),
        _assistant("all done", _near_now(-6)),
    ])
    _seed_schedule([_entry("e1", "go", _near_now(-30), state=schedule.SENT,
                           fired=_near_now(-30), turn="ok",
                           turn_at=_near_now(-5),
                           claude_session_id="sess-a")])
    task = _by_key(client)["sess-a"]
    assert task["live"] is False
    assert task["status"] == "done"


def test_a_send_mark_is_not_the_verdicts_echo(client, projects_dir):
    """A SEND IS TESTIMONY, NOT A TIMESTAMP (Bugbot, PR #1163).

    The row above is the echo rule working: a scheduled run reported, and the
    closing records it wrote in the same breath are not a pulse. Now the user
    types a follow-up into that very task. `tasks_watch.mark_running` says so
    the instant it is sent — earlier than the transcript, earlier than the
    CLI's registry row — and the echo rule would have thrown it away, because
    it measures the transcript's freshness against the verdict and the mark
    lands inside that window by construction: both are 15 seconds wide.

    So the row would have gone on saying `done` until the registry row appeared,
    which is the exact lag the mark exists to close. The echo rule may discount
    what it can re-read off the file; it has no jurisdiction over the page that
    made the send."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("go", _near_now(-30), uuid="u1"),
        _assistant("all done", _near_now(-6)),
    ])
    _seed_schedule([_entry("e1", "go", _near_now(-30), state=schedule.SENT,
                           fired=_near_now(-30), turn="ok",
                           turn_at=_near_now(-5),
                           claude_session_id="sess-a")])
    # After the seeding, before the listing: `reset_cache` (the autouse
    # fixture) clears the marks along with the scans, so a mark set any earlier
    # would not survive to be tested.
    tasks_watch.mark_running("sess-a")
    task = _by_key(client)["sess-a"]
    assert task["live"] is True, "the send outranks the verdict's echo"
    assert task["status"] == "in_progress"


def test_the_registry_catching_up_does_not_reopen_the_echo_gap(
        client, projects_dir, monkeypatch):
    """The same row, two seconds later (Bugbot, PR #1163 round 2).

    `claude -p` publishes its registry row two to four seconds into the turn,
    and from that moment `_live` answers off the registry rather than off the
    mark. If the third value meant "the mark is what decided this" it would go
    false right there, the echo rule would get its vote back, and the row would
    drop from In Progress to Done — returning only once the new prompt reached
    the transcript. The same lag the mark exists to close, now with a flicker in
    front of it.

    So the flag is the mark's STATE. The send either happened in the last
    fifteen seconds or it did not; the registry agreeing does not un-happen it.
    """
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("go", _near_now(-30), uuid="u1"),
        _assistant("all done", _near_now(-6)),
    ])
    _seed_schedule([_entry("e1", "go", _near_now(-30), state=schedule.SENT,
                           fired=_near_now(-30), turn="ok",
                           turn_at=_near_now(-5),
                           claude_session_id="sess-a")])
    # The CLI has published its row: the turn is running, and `_live` now takes
    # the registry branch instead of the mark's.
    monkeypatch.setattr(tasks_watch, "live_from_registry",
                        lambda sid, mtime=None: (True, 0.0))
    tasks_watch.mark_running("sess-a")
    task = _by_key(client)["sess-a"]
    assert task["live"] is True, "the send still outranks the echo"
    assert task["status"] == "in_progress"


def test_a_resolved_run_does_not_silence_a_sibling_still_in_flight(
        client, projects_dir):
    """A message that says it is running by its OWN state — sending, or sent
    with the turn unreported — is real work whatever the newest verdict says,
    and liveness corroborating it must not be withdrawn."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("go", _near_now(-30), uuid="u1"),
        _assistant("first one done", _near_now(-5)),
    ])
    _seed_schedule([
        _entry("e1", "go", _near_now(-30), state=schedule.SENT,
               fired=_near_now(-30), turn="ok", claude_session_id="sess-a"),
        _entry("e2", "and again", _near_now(-10), state=schedule.SENDING,
               claude_session_id="sess-a"),
    ])
    assert _by_key(client)["sess-a"]["status"] == "in_progress"


def test_a_finished_run_is_not_in_progress_however_it_was_pinned(
        client, projects_dir, state_dir):
    """The stale-pin bug, gone by construction rather than by reaping.

    The sessions Inbox's `autoFlow` writes `in_progress` for every session it
    sees running and only writes it back if that same page is still open to
    witness the stop, so a run nobody watched finish left a pin on disk that
    outlived it forever — and the board held cards in In Progress for days over
    runs recorded `done` a day earlier. In Progress is now Claude's output and
    nothing else, so the record is simply not read."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([_entry("e1", "x", T12, state=schedule.SENT, fired=T12,
                           turn="ok", claude_session_id="sess-a")])
    (state_dir / "triage.json").write_text(json.dumps(
        {"sess-a": {"status": "in_progress", "at": str(time.time())}}))

    task = _by_key(client)["sess-a"]
    assert task["live"] is False
    assert task["status"] == "done"


def test_a_recorded_done_does_not_overrule_a_broken_run(client, projects_dir,
                                                        state_dir):
    """Done is a fact about a run, not a place a reader may put a card — the
    Board offers no drop on that lane at all any more. A record left over from
    when it did must not paint a failure green."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([_entry("e1", "x", T12, state=schedule.SENT, fired=T12,
                           turn="failed", claude_session_id="sess-a")])
    (state_dir / "triage.json").write_text(
        json.dumps({"sess-a": {"status": "done"}}))
    task = _by_key(client)["sess-a"]
    assert task["status"] == "blocked"
    assert task["failed"] is True


def test_archiving_a_task_files_every_message_with_it(client, projects_dir,
                                                      state_dir):
    """The filing state. The task is archived, so what is in it is archived —
    including the run that finished, which would otherwise keep speaking."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([_entry("e1", "x", T12, state=schedule.SENT, fired=T12,
                           turn="ok", claude_session_id="sess-a")])
    assert _by_key(client)["sess-a"]["status"] == "done"

    (state_dir / "triage.json").write_text(
        json.dumps({"sess-a": {"status": "archived"}}))
    assert _by_key(client)["sess-a"]["status"] == "archived"


def test_an_archived_task_with_a_run_still_going_stays_in_progress(
        client, projects_dir, state_dir):
    """A run cannot be filed away while it is happening. It keeps going, the
    card keeps reading In Progress, and the task falls into Archive by itself
    once the run ends — nothing has to come back and finish the job."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([_entry("e1", "x", T12, state=schedule.SENDING,
                           claude_session_id="sess-a")])
    (state_dir / "triage.json").write_text(
        json.dumps({"sess-a": {"status": "archived"}}))
    assert _by_key(client)["sess-a"]["status"] == "in_progress"


def test_a_thread_whose_every_message_is_filed_is_archived(client,
                                                           projects_dir):
    """The other way in. Nobody said "archive this task"; every message in it
    was cancelled, which is the same thing said one message at a time."""
    _write_transcript(projects_dir, "sess-a", "/p", [])
    _seed_schedule([
        _entry("e1", "x", T9, state=schedule.CANCELLED,
               claude_session_id="sess-a"),
        _entry("e2", "y", T12, state=schedule.CANCELLED,
               claude_session_id="sess-a"),
    ])
    assert _by_key(client)["sess-a"]["status"] == "archived"


def test_filing_the_newest_message_hands_the_word_back_to_the_one_before(
        client, projects_dir):
    """Cancel the message on top and the run under it speaks again — which is
    what makes filing one message a real gesture rather than a way to silence a
    whole thread."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("pull the news", T9, uuid="a1")])
    _seed_schedule([
        _entry("e1", "pull the news", T9, state=schedule.SENT, fired=T9,
               turn="failed", claude_session_id="sess-a"),
        _entry("e2", "and again", T12, state=schedule.CANCELLED,
               claude_session_id="sess-a"),
    ])
    assert _by_key(client)["sess-a"]["status"] == "blocked"


def test_an_unreadable_created_stamp_still_leaves_a_row(client, tmp_path):
    """The dates on this row are floats and 0.0 is how they say "never", so the
    one place a stamp is parsed for activity has to answer in floats too. A None
    reaching the arithmetic raises `TypeError`, which `api_tasks` catches per
    task — the row would not be wrong, it would be GONE."""
    _seed_schedule([_entry("e1", "x", T12, target=str(tmp_path),
                           created="whenever")])
    task = _tasks(client)[0]
    assert task["status"] == "upcoming"
    assert task["last_active"] > 0, "the due time still surfaces it"


def test_a_dead_turn_is_reported_as_a_failure(client, projects_dir):
    """`sent` only means the SESSION STARTED; reporting a dead turn as a clean
    send sends the user looking in the wrong place.

    It is a STATUS, not only the flag beside it. As `done` with a flag, every
    view had to remember to read the flag to say anything at all, and one that
    did not simply never showed the failure."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("pull the news", T9, uuid="a1")])
    _seed_schedule([_entry("e1", "pull the news", T9, state=schedule.SENT,
                           fired=T9, turn="failed", claude_session_id="sess-a")])
    task = _by_key(client)["sess-a"]
    assert task["failed"] is True
    assert task["messages"][0]["state"] == "error"
    assert task["status"] == "blocked"


# ------------------------------------------------------- a turn the API killed
# A chat turn can die without the schedule store ever hearing about it: the
# failure is written into the TRANSCRIPT as an assistant row flagged
# `isApiErrorMessage`. Reading only the prompts made every such turn read
# `done` (R2-3, R2-14) — the message was there, so the task had happened.


def test_a_chat_turn_that_died_on_an_api_error_is_blocked(client,
                                                          projects_dir):
    """The prompt went out and NOTHING answered it. `done` is the one word this
    must not say: the user's ask is still un-run, and the only surface that
    could tell them is the row."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("wire up the chart", T9, uuid="a1"),
        _api_error("You've hit your session limit \u00b7 resets 7:20pm", T10,
                   status=429)])
    task = _by_key(client)["sess-a"]
    assert task["messages"][0]["turn"] == "error"
    assert task["status"] == "blocked"
    # …AND THE LANE HOLDS MORE THAN ONE KIND OF NOT-MOVING. This one is the
    # plan's usage limit, which is not a fault and has no Retry: the word says
    # so, and `resumes_at` is 0.0 because nothing has been scheduled to pick it
    # back up. See the comeback test below for the other half.
    assert task["blocked_reason"] == "usage_limit"
    assert task["resumes_at"] == 0.0
    assert task["messages"][0]["limited"] is True


def test_a_usage_limit_is_blocked_and_not_in_progress(client, projects_dir):
    """AKSHIL'S SCREENSHOT, 2026-09-12: a chat that hit the plan's usage limit
    showed `in_progress` with the failed-red ring on it, and the board put it in
    In Progress.

    The failure row is itself a write, so the 45-second liveness window read the
    corpse as a pulse — while the ring, which reads `failed`, read the failure.
    One run, two answers, and the one the lane went with is the one that hides
    the fact that nothing will happen until the window resets."""
    fresh = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - 1))
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("wire up the chart", fresh, uuid="a1"),
        _api_error("Claude usage limit reached", fresh, status=429)])
    task = _by_key(client)["sess-a"]

    assert task["status"] == "blocked"
    assert task["live"] is False
    assert task["failed"] is True
    assert task["blocked_reason"] == "usage_limit"


def test_a_usage_limit_with_a_comeback_scheduled_says_when_it_resumes(
        client, projects_dir, tmp_path):
    """PR #1107's comeback, read from the row. The chat schedules a
    continuation on this session at the reset the CLI reported, and the row's
    job is to say so: `usage_limit` is why it is not moving and `resumes_at` is
    when it stops not moving."""
    fresh = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - 1))
    later = time.strftime("%Y-%m-%dT%H:%M:%SZ",
                          time.gmtime(time.time() + 3600))
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("wire up the chart", fresh, uuid="a1"),
        _api_error("You've hit your session limit \u00b7 resets 7:20pm", fresh,
                   status=429)])
    _seed_schedule([_entry("e1", schedule.COMEBACK_PROMPT, later,
                           target=str(tmp_path), session_id="sess-a",
                           claude_session_id="sess-a",
                           title="Continue after usage limit")])

    task = _by_key(client)["sess-a"]
    assert task["status"] == "blocked"
    assert task["blocked_reason"] == "usage_limit"
    assert task["resumes_at"] == task["next_run"] > 0


def test_resumes_at_is_the_comeback_entry_and_not_whatever_runs_next(
        client, projects_dir, tmp_path):
    """🟡 review, 2026-09-12. `resumes_at` was the task's next pending run of
    ANY kind, so a nightly repeat due before the window reopened made this row
    promise the plan resets at 6pm — a sentence about the plan's clock built out
    of somebody's calendar. The comeback PR #1107 scheduled is the only entry
    that answers it, and its title is the mark it carries."""
    fresh = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - 1))
    soon = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 600))
    later = time.strftime("%Y-%m-%dT%H:%M:%SZ",
                          time.gmtime(time.time() + 3600))
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("wire up the chart", fresh, uuid="a1"),
        _api_error("You've hit your session limit \u00b7 resets 7:20pm", fresh,
                   status=429)])
    _seed_schedule([
        # An unrelated message of this task's, due FIRST.
        _entry("e0", "post the digest", soon, target=str(tmp_path),
               session_id="sess-a", claude_session_id="sess-a",
               title="Nightly digest"),
        _entry("e1", schedule.COMEBACK_PROMPT, later,
               target=str(tmp_path), session_id="sess-a",
               claude_session_id="sess-a",
               title="Continue after usage limit"),
    ])

    task = _by_key(client)["sess-a"]
    assert task["blocked_reason"] == "usage_limit"
    # The next run is the digest; the row does not say the plan resets then.
    assert task["next_run_entry"] == "e0"
    assert task["resumes_at"] > task["next_run"] > 0


def test_resumes_at_is_0_when_the_comeback_is_gone(client, projects_dir,
                                                    tmp_path):
    """The comeback was cancelled, or the POST that made it failed. A pending
    message that is not the comeback is not a reset time, so the row says
    nothing rather than the wrong thing."""
    fresh = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - 1))
    soon = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 600))
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("wire up the chart", fresh, uuid="a1"),
        _api_error("Claude usage limit reached", fresh, status=429)])
    _seed_schedule([_entry("e0", "post the digest", soon, target=str(tmp_path),
                           session_id="sess-a", claude_session_id="sess-a",
                           title="Nightly digest")])

    task = _by_key(client)["sess-a"]
    assert task["blocked_reason"] == "usage_limit"
    assert task["resumes_at"] == 0.0


def test_an_ordinary_reply_after_the_limit_takes_the_row_back(client,
                                                              projects_dir):
    """The mark is on the LAST answer, not on any answer: the window reopened,
    the comeback ran, and the conversation is ordinary again with nothing to
    undo."""
    fresh = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - 1))
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("wire up the chart", fresh, uuid="a1"),
        _api_error("Claude usage limit reached", fresh, status=429),
        _assistant("here it is", fresh)])
    task = _by_key(client)["sess-a"]

    assert task["blocked_reason"] == ""
    assert task["resumes_at"] == 0.0
    assert task["messages"][0]["limited"] is False


def test_a_chat_turn_the_api_killed_reports_failed_on_the_row_too(client,
                                                                  projects_dir):
    """`failed` and `blocked_reason` are two halves of ONE answer and cannot
    disagree. `_failed` read only `state == "error"` and `turn == "unknown"`, so
    this task said `blocked_reason: "failed"` (the status's own fallback) with
    `failed: False` beside it — the caption said the run broke and the flag that
    paints the ring red said it did not."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("wire up the chart", T9, uuid="a1"),
        _api_error("API Error: Can't reach the API server (ENOTFOUND)", T10)])
    task = _by_key(client)["sess-a"]
    assert task["messages"][0]["turn"] == "error"
    assert task["status"] == "blocked"
    assert task["blocked_reason"] == "failed"
    assert task["failed"] is True


def test_an_api_error_the_turn_recovered_from_is_not_blocked(client,
                                                             projects_dir):
    """THE LAST reply, not any reply. The Wi-Fi comes back and the retry
    answers — a turn that finished is finished, and parking it in Blocked
    forever would be the same defect pointing the other way."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("wire up the chart", T9, uuid="a1"),
        _api_error("API Error: Can't reach the API server (ENOTFOUND)", T10),
        _assistant("done - the chart is wired up", T11)])
    task = _by_key(client)["sess-a"]
    assert task["messages"][0]["turn"] == "idle"
    assert task["status"] == "done"


def test_the_api_error_flag_is_read_by_value_not_by_presence(client,
                                                             projects_dir):
    """Every ordinary assistant row carries the flag as `false`, so a reader
    that asked whether the KEY was there would report the whole machine
    blocked."""
    ordinary = _assistant("here you go", T10)
    ordinary["isApiErrorMessage"] = False
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("wire up the chart", T9, uuid="a1"), ordinary])
    task = _by_key(client)["sess-a"]
    assert task["messages"][0]["turn"] == "idle"
    assert task["status"] == "done"


def test_both_read_paths_agree_about_a_turn_the_api_killed(client,
                                                           projects_dir):
    """The listing parses a transcript incrementally and Show more parses the
    whole file — two readers of the same fact, and a row that says blocked over
    a thread that says done is a page arguing with itself.

    Two prompts, because a new prompt starts its own turn: the first died, the
    second was answered, and neither may borrow the other's fate."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("wire up the chart", T9, uuid="a1"),
        _api_error("You've reached your Fable 5 limit. /model to switch.", T10,
                   status=429),
        _user("try again", T11, uuid="a2"),
        _assistant("done - the chart is wired up", T12)])

    listed = _by_key(client)["sess-a"]["messages"]
    assert [(m["body"], m["turn"]) for m in listed] == [
        ("try again", "idle"), ("wire up the chart", "error")]

    r = client.get("/api/tasks/sess-a/messages")
    assert r.status_code == 200, r.text
    threaded = r.json()["messages"]
    assert [(m["body"], m["turn"]) for m in threaded] == [
        ("try again", "idle"), ("wire up the chart", "error")]


def test_a_skipped_occurrence_does_not_speak_for_the_task(client,
                                                          projects_dir):
    """A run the coalescer dropped was filed away and never attempted. Only
    something that actually ran can fail, and calling a routine skip a failure
    makes ordinary behaviour look like breakage — so it says nothing at all and
    the session's own prompt speaks."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([_entry("e1", "every morning", T12, template_id="tpl",
                           state=schedule.MISSED,
                           error="skipped: only the latest missed run is sent",
                           claude_session_id="sess-a")])
    task = _by_key(client)["sess-a"]
    assert task["messages"][0]["state"] == "skipped"
    assert task["status"] == "done"
    assert task["failed"] is False


# --------------------------------------------------------------- archiving it
# `POST /api/tasks/archive` — one gesture with two halves: the work is called
# off and the session is filed.


def test_archiving_cancels_the_work_and_files_the_session(client, projects_dir,
                                                          state_dir):
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([
        _entry("e1", "ran", T9, state=schedule.SENT, fired=T9, turn="ok",
               claude_session_id="sess-a"),
        _entry("e2", "tomorrow", T12, claude_session_id="sess-a"),
    ])
    r = client.post("/api/tasks/archive", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert r.status_code == 200, r.text
    assert r.json()["cancelled"] == 1
    assert r.json()["filed"] is True

    states = {e["id"]: e["state"] for e in schedule.list_entries()}
    assert states["e2"] == schedule.CANCELLED, "the run ahead is called off"
    assert states["e1"] == schedule.SENT, "what already ran is left alone"
    rec = json.loads((state_dir / "triage.json").read_text())["sess-a"]
    assert rec["status"] == "archived"
    assert _by_key(client)["sess-a"]["status"] == "archived"


def test_archive_with_teardown_false_passes_it_through(client, projects_dir,
                                                       monkeypatch):
    """The right rail's "Archive all tasks" files each hidden task with
    `teardown: false`, the folder archive's way (`_archive_folder`): no live
    session stopped, no worktree removed. The single archive keeps it."""
    import fused_render.server.routers.tasks as tasks_router
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    seen = []
    real = tasks_router.archive_task

    def spy(task, parked, teardown=True):
        seen.append(teardown)
        return real(task, parked, teardown=teardown)

    monkeypatch.setattr(tasks_router, "archive_task", spy)
    r = client.post("/api/tasks/archive", headers={"X-Fused": "1"},
                    json={"key": "sess-a", "teardown": False})
    assert r.status_code == 200, r.text
    assert r.json()["filed"] is True
    r = client.post("/api/tasks/archive", headers={"X-Fused": "1"},
                    json={"key": "sess-a"})
    assert r.status_code == 200, r.text
    assert seen == [False, True]


def test_archiving_stops_the_rule_behind_the_next_occurrence(client,
                                                             projects_dir):
    """A recurring rule that keeps materialising occurrences is a rule that
    keeps un-archiving the task — the one thing filing something away must
    never do."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([
        _entry("tpl", "every day", T9, state=schedule.RECURRING,
               repeats="0 9 * * *", claude_session_id="sess-a"),
        _entry("e2", "every day", T12, template_id="tpl",
               claude_session_id="sess-a"),
    ])
    r = client.post("/api/tasks/archive", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert r.status_code == 200, r.text

    states = {e["id"]: e["state"] for e in schedule.list_entries()}
    assert states["tpl"] == schedule.CANCELLED
    assert states["e2"] == schedule.CANCELLED
    assert r.json()["cancelled"] == 1, "the rule takes its occurrence with it"


def test_archiving_leaves_a_send_already_away_alone(client, projects_dir):
    """`sending` means the helper is away and the turn may have started, so
    "cancelled" would be a claim this server cannot make good on. It runs, the
    card reads In Progress, and Archive collects it afterwards."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([_entry("e1", "x", T9, state=schedule.SENDING,
                           claude_session_id="sess-a")])
    r = client.post("/api/tasks/archive", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert r.status_code == 200, r.text
    assert r.json()["cancelled"] == 0
    assert schedule.list_entries()[0]["state"] == schedule.SENDING
    assert _by_key(client)["sess-a"]["status"] == "in_progress"


def test_archiving_a_task_with_no_session_only_cancels(client, tmp_path):
    """A message scheduled for tomorrow that has never run has no session to
    file. Cancelling it leaves nothing for a row to be about, which is
    `_is_task`'s rule and older than this endpoint."""
    _seed_schedule([_entry("e1", "tomorrow", T12, target=str(tmp_path))])
    key = _tasks(client)[0]["key"]
    r = client.post("/api/tasks/archive", headers={"X-Fused": "1"}, json={"key": key})
    assert r.status_code == 200, r.text
    body = r.json()
    # `teardown` is the report of what archive took down with the task; a task
    # that never ran has nothing to take down.
    assert body.pop("teardown") == {"stopped": 0, "killed": [], "removed": [],
                                    "kept": [], "gone": []}
    assert body == {"ok": True, "key": key, "cancelled": 1, "filed": False,
                    "stopped": False}
    assert schedule.list_entries()[0]["state"] == schedule.CANCELLED
    assert _tasks(client) == []


def test_archiving_a_task_that_is_not_there_is_a_404(client):
    assert client.post("/api/tasks/archive", headers={"X-Fused": "1"},
                       json={"key": "nope"}).status_code == 404


def test_archiving_without_a_key_is_a_400(client):
    assert client.post("/api/tasks/archive", headers={"X-Fused": "1"},
                       json={"key": "  "}).status_code == 400


# ------------------------------------------------------------- unarchiving it
# `POST /api/tasks/unarchive` — the drag out of the Archive lane. ONE half of
# archiving undone (the filing), no lane named, no run started.


def test_unarchiving_drops_the_filing_and_the_task_lands_where_it_derives(
        client, projects_dir, state_dir):
    """The whole move. The user drops the card somewhere outside Archive; what
    that MEANS is "not put away any more", and the lane it lands in is derived
    from the thread — here `done`, because the one run ended."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([_entry("e1", "ran", T9, state=schedule.SENT, fired=T9,
                           turn="ok", claude_session_id="sess-a")])
    client.post("/api/tasks/archive", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert _by_key(client)["sess-a"]["status"] == "archived"

    r = client.post("/api/tasks/unarchive", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert r.status_code == 200, r.text
    assert r.json() == {"ok": True, "key": "sess-a", "unfiled": True,
                        "status": "done"}
    assert "status" not in json.loads(
        (state_dir / "triage.json").read_text())["sess-a"]
    assert _by_key(client)["sess-a"]["status"] == "done", "the derived lane is back"


def test_unarchiving_reports_the_derived_lane_not_the_one_dropped_on(
        client, projects_dir):
    """A failed run derives `failed` however the card was dragged — and the verb
    takes no lane to be told otherwise with, which is the design."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([_entry("e1", "broke", T12, state=schedule.SENT, fired=T12,
                           turn="failed", claude_session_id="sess-a")])
    client.post("/api/tasks/archive", headers={"X-Fused": "1"}, json={"key": "sess-a"})

    r = client.post("/api/tasks/unarchive", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "blocked"
    assert _by_key(client)["sess-a"]["status"] == "blocked"


def test_unarchiving_keeps_the_note_the_tag_and_the_read_mark(client,
                                                              projects_dir,
                                                              state_dir):
    """`clear_triage` drops the STATUS and its stamp, nothing else: a note, a
    tag or a read mark on that session is somebody else's data."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    client.post("/api/tasks/archive", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    triage_path = state_dir / "triage.json"
    rec = json.loads(triage_path.read_text())
    rec["sess-a"].update({"note": "keep me", "tags": ["blue"], "read": "1"})
    triage_path.write_text(json.dumps(rec))

    assert client.post("/api/tasks/unarchive", headers={"X-Fused": "1"},
                       json={"key": "sess-a"}).status_code == 200
    kept = json.loads(triage_path.read_text())["sess-a"]
    assert kept == {"note": "keep me", "tags": ["blue"], "read": "1"}


def test_unarchiving_starts_no_run_and_revives_no_cancelled_work(client,
                                                                 projects_dir):
    """The one thing this must never do. Archiving cancelled the run ahead; a
    booked run that came back to life because somebody put the card back on the
    board would be a message firing that nobody asked for twice."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([
        _entry("e1", "ran", T9, state=schedule.SENT, fired=T9, turn="ok",
               claude_session_id="sess-a"),
        _entry("e2", "tomorrow", T12, claude_session_id="sess-a"),
    ])
    client.post("/api/tasks/archive", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    before = {e["id"]: dict(e) for e in schedule.list_entries()}

    r = client.post("/api/tasks/unarchive", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert r.status_code == 200, r.text
    assert {e["id"]: dict(e) for e in schedule.list_entries()} == before, \
        "the schedule is not touched at all — nothing sent, nothing revived"
    assert r.json()["status"] == "done", "no pending work, so nothing is Upcoming"


def test_unarchiving_a_task_that_was_not_filed_says_so_and_still_answers(
        client, projects_dir):
    """A card that reads Archive because its every message was filed away
    (cancelled) has no triage record to drop. The verb is a no-op rather than an
    error — and the honest `unfiled: False` is how the client knows the lane it
    is being told about is not going to change."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([_entry("e1", "x", T9, state=schedule.CANCELLED,
                           claude_session_id="sess-a")])
    r = client.post("/api/tasks/unarchive", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert r.status_code == 200, r.text
    assert r.json()["unfiled"] is False


def test_unarchiving_a_task_with_no_session_only_answers(client, tmp_path):
    """Nothing to un-file — the row had no session to file in the first place."""
    _seed_schedule([_entry("e1", "tomorrow", T12, target=str(tmp_path))])
    key = _tasks(client)[0]["key"]
    r = client.post("/api/tasks/unarchive", headers={"X-Fused": "1"}, json={"key": key})
    assert r.status_code == 200, r.text
    assert r.json()["unfiled"] is False
    assert r.json()["status"] == "upcoming"
    assert schedule.list_entries()[0]["state"] == schedule.PENDING


def test_unarchiving_a_task_that_is_not_there_is_a_404(client):
    assert client.post("/api/tasks/unarchive", headers={"X-Fused": "1"},
                       json={"key": "nope"}).status_code == 404


def test_unarchiving_without_a_key_is_a_400(client):
    assert client.post("/api/tasks/unarchive", headers={"X-Fused": "1"},
                       json={"key": "  "}).status_code == 400


def test_unarchiving_takes_no_lane(client, projects_dir):
    """The lane a card was dropped on is not this verb's business, and a caller
    that sends one must not be able to steer the answer with it."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([_entry("e1", "ran", T9, state=schedule.SENT, fired=T9,
                           turn="ok", claude_session_id="sess-a")])
    client.post("/api/tasks/archive", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    r = client.post("/api/tasks/unarchive", headers={"X-Fused": "1"},
                    json={"key": "sess-a", "status": "in_progress",
                          "lane": "in_progress"})
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "done", "derived, not asserted"


# ---------------------------------------------------------------- deleting it
# `POST /api/tasks/delete` — archive's first half (cancel the pending work)
# plus a tombstone instead of a triage record: the row is gone from every
# listing, the transcript is not touched (D306), and activity newer than the
# tombstone revives the row rather than running invisibly.


def test_deleting_cancels_the_work_and_hides_the_row_everywhere(
        client, projects_dir, state_dir):
    path = _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([_entry("e1", "tomorrow", T12, claude_session_id="sess-a")])
    r = client.post("/api/tasks/delete", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert r.status_code == 200, r.text
    assert r.json() == {"ok": True, "key": "sess-a", "cancelled": 1,
                        "erased_transcript": False}
    # The row is gone from the listing AND the sidebar's pulse — one decision
    # in _collect, so no surface has to know why.
    assert _tasks(client) == []
    assert _pulse(client) == []
    # The work ahead was called off, not orphaned behind a hidden row...
    assert schedule.list_entries()[0]["state"] == schedule.CANCELLED
    # ...and the transcript is exactly where it was: D306, checked in fact and
    # not only in the payload's promise.
    assert path.exists()
    rec = json.loads((state_dir / "deleted.json").read_text())["sess-a"]
    assert rec["at"] > 0


def test_deleting_stops_the_rule_behind_the_next_occurrence(client,
                                                            projects_dir):
    """Same reason as archiving: a rule that keeps materialising occurrences
    would keep resurrecting the task — worse here, because each occurrence is
    activity NEWER than the tombstone and would revive the row on its own."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([
        _entry("tpl", "every day", T9, state=schedule.RECURRING,
               repeats="0 9 * * *", claude_session_id="sess-a"),
        _entry("e2", "every day", T12, template_id="tpl",
               claude_session_id="sess-a"),
    ])
    r = client.post("/api/tasks/delete", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert r.status_code == 200, r.text
    states = {e["id"]: e["state"] for e in schedule.list_entries()}
    assert states["tpl"] == schedule.CANCELLED
    assert states["e2"] == schedule.CANCELLED
    assert _tasks(client) == []


def test_deleting_kills_a_rule_even_between_its_occurrences(client,
                                                            projects_dir):
    """The materialiser mints lazily, so between a run going out and the next
    tick a live rule has NO pending occurrence. A delete that only reads
    template ids off pending rows walks straight past the machine that will
    mint the next one — with a `created` stamp newer than the tombstone, which
    is the revival rule's front door. The rule itself has to die (bugbot,
    2026-08-19)."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([
        _entry("tpl", "every day", T9, state=schedule.RECURRING,
               repeats="0 9 * * *", claude_session_id="sess-a"),
        # The rule's only trace in the task: an occurrence that already ran.
        _entry("e1", "every day", T9, state=schedule.SENT, fired=T9,
               turn="ok", template_id="tpl", claude_session_id="sess-a"),
    ])
    r = client.post("/api/tasks/delete", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert r.status_code == 200, r.text
    assert r.json()["cancelled"] == 1, "the rule itself is what gets called off"

    states = {e["id"]: e["state"] for e in schedule.list_entries()}
    assert states["tpl"] == schedule.CANCELLED
    assert states["e1"] == schedule.SENT, "what already ran is left alone"

    # The scheduler's next materialisation pass now has nothing to mint from:
    # no new occurrence appears, so nothing can postdate the tombstone, and the
    # deleted row stays deleted.
    schedule._materialize(schedule._now())
    assert {e["id"] for e in schedule.list_entries()} == {"tpl", "e1"}
    assert "sess-a" not in _by_key(client)


def test_deleting_one_run_of_a_fresh_session_series_spares_the_series(
        client, projects_dir):
    """The other edge of the same knife (bugbot, 2026-08-19). A
    `new_task_each_run` rule mints every future run into a FRESH session, so
    each spent run is its own task — and deleting one of them must not reach
    up its `template_id` and kill the live series, nor take the pending
    occurrence that belongs to a different (future) task with it. The rule is
    behind this task's PAST, not its future: nothing it ever mints can land on
    the deleted key, so the tombstone holds without the series dying."""
    _write_transcript(projects_dir, "sess-b", "/p", [_user("hi", T9)])
    _seed_schedule([
        _entry("tpl", "every day", T9, state=schedule.RECURRING,
               repeats="0 9 * * *", new_task_each_run=True),
        # Yesterday's run: it started a fresh session, which is the task
        # being deleted.
        _entry("e1", "every day", T9, state=schedule.SENT, fired=T9,
               turn="ok", template_id="tpl", claude_session_id="sess-b",
               new_task_each_run=True),
        # The next run, already minted, session still unwritten — a different
        # task (its own pending: row), not the one being deleted.
        _entry("e2", "every day", T12, template_id="tpl",
               new_task_each_run=True),
    ])
    assert client.post("/api/tasks/archive", headers={"X-Fused": "1"},
                       json={"key": "sess-b"}).status_code == 200
    r = client.post("/api/tasks/delete", headers={"X-Fused": "1"}, json={"key": "sess-b"})
    assert r.status_code == 200, r.text
    assert r.json()["cancelled"] == 0, "nothing of this task's own was pending"

    states = {e["id"]: e["state"] for e in schedule.list_entries()}
    assert states["tpl"] == schedule.RECURRING, "the series lives on"
    assert states["e2"] == schedule.PENDING, "the next task's run is untouched"
    assert states["e1"] == schedule.SENT

    # And the series keeps working: the materialiser still has its template
    # (e2 pending means nothing new to mint), while the deleted row stays gone.
    schedule._materialize(schedule._now())
    by_key = _by_key(client)
    assert "sess-b" not in by_key
    assert tasks_store.pending_key("e2") in by_key


def test_deleting_a_running_task_is_refused(client, projects_dir):
    """A live turn cannot be cancelled, so deleting now would hide work that
    is still happening. 409, row untouched, nothing cancelled."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([_entry("e1", "x", T9, state=schedule.SENDING,
                           claude_session_id="sess-a")])
    r = client.post("/api/tasks/delete", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert r.status_code == 409, r.text
    assert schedule.list_entries()[0]["state"] == schedule.SENDING
    assert _by_key(client)["sess-a"]["status"] == "in_progress"


def test_deleting_an_archived_task_takes_the_row_out_of_archive(
        client, projects_dir):
    """The Archive lane is where deletable rows accumulate — a filed task is
    settled by construction, so the delete goes through and the lane shrinks."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    client.post("/api/tasks/archive", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert _by_key(client)["sess-a"]["status"] == "archived"
    r = client.post("/api/tasks/delete", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert r.status_code == 200, r.text
    assert _tasks(client) == []


def test_deleting_a_task_with_no_session_leaves_no_shell(client, tmp_path):
    """A message scheduled for tomorrow that never ran: cancelling it already
    leaves nothing for a row to be about (_is_task), and the tombstone makes
    the same answer hold even before the cancel settles."""
    _seed_schedule([_entry("e1", "tomorrow", T12, target=str(tmp_path))])
    key = _tasks(client)[0]["key"]
    r = client.post("/api/tasks/delete", headers={"X-Fused": "1"}, json={"key": key})
    assert r.status_code == 200, r.text
    assert r.json()["cancelled"] == 1
    assert _tasks(client) == []


def test_an_entry_created_after_the_delete_revives_the_task(client,
                                                            projects_dir):
    """The tombstone hides the row only while it is the newest thing about the
    task: a message scheduled into the conversation AFTERWARDS brings the row
    back — hidden work must never run invisibly. It is the entry's CREATED
    stamp that answers, never its due time: a cancelled entry's future due is
    a corpse with a date on it, not news."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    client.post("/api/tasks/delete", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert _tasks(client) == []
    _seed_schedule([_entry("e9", "again", T12, claude_session_id="sess-a",
                           created="2036-01-01T00:00:00Z")])
    assert "sess-a" in _by_key(client)


def test_a_user_message_after_the_delete_revives_the_task(
        client, projects_dir):
    """The other kind of later activity: the user said something in the
    session itself. It is the MESSAGE that answers, not the file — a
    `type: "user"` row stamped after the tombstone."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    client.post("/api/tasks/delete", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert _tasks(client) == []
    _write_transcript(projects_dir, "sess-a", "/p",
                      [_user("hi", T9), _user("and one more thing", _later())])
    assert "sess-a" in _by_key(client)


def test_the_exit_rows_of_a_closing_session_do_not_revive_the_task(
        client, projects_dir):
    """THE GHOST ROW (Akshil, 2026-09-20). Deleting a task takes the transcript
    away, but the `claude` behind it is usually still alive — an app chat until
    session_host's 30 s idle reap, a terminal until the user quits — and on its
    way out Claude Code 2.1.x appends its bookkeeping: `last-prompt`,
    `ai-title`, `mode`, `permission-mode`, `atis-latch`, `cost-state`. The file
    is back, newer than the tombstone, holding nothing anybody typed, and the
    row came back blank and done half a minute after it was deleted. No row
    here carries a timestamp, so none of them is news."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi r1", T9)])
    client.post("/api/tasks/delete", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert _tasks(client) == []
    path = _write_transcript(projects_dir, "sess-a", "/p", _EXIT_ROWS)
    future = time.time() + 60
    os.utime(path, (future, future))
    assert _tasks(client) == []


def test_a_rewritten_transcript_with_nothing_newer_stays_deleted(
        client, projects_dir):
    """The same rule from the other side: the file is rewritten whole — newer
    mtime, bigger, the conversation intact — but the newest thing the USER
    said still predates the tombstone. A moved mtime is not a message."""
    path = _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    client.post("/api/tasks/delete", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert _tasks(client) == []
    _write_transcript(projects_dir, "sess-a", "/p",
                      [_user("hi", T9), _assistant("hello", T10)] + _EXIT_ROWS)
    future = time.time() + 60
    os.utime(path, (future, future))
    assert _tasks(client) == []


def test_deleting_a_task_that_is_not_there_is_a_404(client):
    assert client.post("/api/tasks/delete", headers={"X-Fused": "1"},
                       json={"key": "nope"}).status_code == 404


def test_deleting_without_a_key_is_a_400(client):
    assert client.post("/api/tasks/delete", headers={"X-Fused": "1"},
                       json={"key": "  "}).status_code == 400


# ------------------------------------------------------------- erasing it
# `POST /api/tasks/erase` — delete's cancel-and-tombstone, and then the
# session itself: transcript, sidecars, triage, read marks (D740). The softer
# verb above is unchanged and still keeps the transcript (D306).


def test_history_of_an_erased_task_says_so(client, projects_dir, state_dir,
                                            tmp_path, monkeypatch):
    """A stale row pressed after its task was erased used to open a BLANK chat:
    `_history` answers a missing transcript with the same empty payload a
    not-yet-written chat gets. The endpoint marks the erased case from the
    tombstone store, so the page can say what happened (Akshil, 2026-09-15)."""
    import importlib.util
    import os as _os
    spec = importlib.util.spec_from_file_location(
        "claude_agent_deleted",
        _os.path.join("fused_render", "claude_agent", "agent.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    monkeypatch.setattr(mod, "PROJECTS", str(projects_dir))
    monkeypatch.setattr(mod, "RUNS", str(tmp_path / "runs"))
    monkeypatch.setattr(tasks_mod, "_agent_module", lambda: mod)
    target = tmp_path / "p"
    target.mkdir()
    encoded = mod._munge(str(target))
    _write_transcript(projects_dir, "sess-a", str(target), [_user("hi", T9)],
                      encoded=encoded)
    params = {"file": str(target), "session_id": "sess-a", "native": "1"}
    # Listed first, as any row a person can press has been: the listing is
    # what hands the session its TASK number, and the erase stamps THAT record
    # (`forget_session`) — the mark the history endpoint reads.
    assert _tasks(client)[0]["key"] == "sess-a"

    before = client.get("/api/claude-sessions/history", params=params).json()
    assert before["turns"] and "deleted" not in before

    assert client.post("/api/tasks/erase", headers={"X-Fused": "1"}, json={"key": "sess-a"}).status_code == 200
    after = client.get("/api/claude-sessions/history", params=params).json()
    assert after["turns"] == []
    assert after["deleted"] is True

    # A chat that simply has not written its first row is NOT deleted.
    fresh = client.get("/api/claude-sessions/history",
                       params={**params, "session_id": "sess-new"}).json()
    assert fresh["turns"] == [] and "deleted" not in fresh

    # A SOFT delete (row tombstoned, transcript kept, revivable) is not "gone"
    # either — even for a session that has nothing written yet. The mark reads
    # the erase store, not `deleted.json`, which both verbs write.
    tasks_store.mark_deleted("sess-new")
    soft = client.get("/api/claude-sessions/history",
                      params={**params, "session_id": "sess-new"}).json()
    assert soft["turns"] == [] and "deleted" not in soft


def test_erasing_takes_the_session_off_the_disk_and_out_of_state(
        client, projects_dir, state_dir):
    path = _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    sidecar = path.parent / "sess-a"
    sidecar.mkdir()
    (sidecar / "subagent.jsonl").write_text("{}\n")
    client.post("/api/tasks/archive", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert json.loads((state_dir / "triage.json").read_text())["sess-a"]

    r = client.post("/api/tasks/erase", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert r.status_code == 200, r.text
    assert r.json() == {"ok": True, "key": "sess-a", "cancelled": 0,
                        "erased_transcript": True, "removed": 2}
    # The conversation is GONE — transcript and the subagent sidecars beside
    # it — which is the whole difference from delete.
    assert not path.exists()
    assert not sidecar.exists()
    # Nothing left in state to be about it, and the key is tombstoned anyway
    # so a straggler cannot revive the row for a poll.
    assert json.loads((state_dir / "triage.json").read_text()) == {}
    assert json.loads((state_dir / "deleted.json").read_text())["sess-a"]["at"] > 0
    assert _tasks(client) == []
    assert _pulse(client) == []


def test_erasing_reaches_every_copy_of_the_transcript(client, projects_dir):
    """Copy-on-resume can leave the same session id under two encoded cwds.
    One survivor keeps the conversation readable and the row revivable, so the
    erase globs across every project dir rather than trusting the row's own
    path."""
    first = _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)],
                              encoded="-p")
    second = _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)],
                               encoded="-p-copy")
    r = client.post("/api/tasks/erase", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert r.status_code == 200, r.text
    assert r.json()["removed"] == 2
    assert not first.exists() and not second.exists()


def test_erasing_forgets_the_read_marks_but_keeps_the_number(
        client, projects_dir, state_dir):
    """Read marks are per-message on messages that no longer exist. The task
    NUMBER is the one thing kept: allocation is max-seen-plus-one read off
    task_ids.json, so dropping the record would hand TASK-001 to the next task
    somebody starts."""
    _already_using(state_dir)
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    assert client.post("/api/tasks/read", headers={"X-Fused": "1"},
                       json={"key": "sess-a", "message_id": "MSG-001"}
                       ).status_code == 200
    assert "sess-a" in json.loads((state_dir / "read.json").read_text())
    assert _by_key(client)["sess-a"]["task_id"] == "TASK-001"
    numbers = tasks_store.task_ids()
    assert numbers["sess-a"]["n"] == 1

    assert client.post("/api/tasks/erase", headers={"X-Fused": "1"},
                       json={"key": "sess-a"}).status_code == 200
    assert "sess-a" not in json.loads((state_dir / "read.json").read_text())
    assert tasks_store.task_ids()["sess-a"] == numbers["sess-a"], \
        "the mapping stays as a reservation, so the number is never reused"

    # And the proof of what the reservation is for: the next session in the
    # same project is TASK-002, not the erased task's name.
    _write_transcript(projects_dir, "sess-b", "/p", [_user("hi", T12)])
    assert _by_key(client)["sess-b"]["task_id"] == "TASK-002"


def test_erasing_a_running_task_is_refused(client, projects_dir):
    """Worse than delete's version of the same refusal: this one would remove
    a file under a process still writing to it."""
    path = _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([_entry("e1", "x", T9, state=schedule.SENDING,
                           claude_session_id="sess-a")])
    r = client.post("/api/tasks/erase", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert r.status_code == 409, r.text
    assert path.exists()
    assert _by_key(client)["sess-a"]["status"] == "in_progress"


def test_erasing_cancels_the_rule_behind_the_task(client, projects_dir):
    """Delete's first half, unchanged: the rule dies before the occurrence it
    would otherwise mint back."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([
        _entry("tpl", "every day", T9, state=schedule.RECURRING,
               repeats="0 9 * * *", claude_session_id="sess-a"),
        _entry("e2", "every day", T12, template_id="tpl",
               claude_session_id="sess-a"),
    ])
    r = client.post("/api/tasks/erase", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert r.status_code == 200, r.text
    assert r.json()["cancelled"] == 1, \
        "cancelling the rule already withdrew the occurrence it had minted"
    states = {e["id"]: e["state"] for e in schedule.list_entries()}
    assert states == {"tpl": schedule.CANCELLED, "e2": schedule.CANCELLED}


def test_erasing_a_task_with_no_session_only_cancels(client, tmp_path):
    """A message scheduled for tomorrow that never ran has no transcript to
    erase, so the answer says so instead of pretending."""
    _seed_schedule([_entry("e1", "tomorrow", T12, target=str(tmp_path))])
    key = _tasks(client)[0]["key"]
    r = client.post("/api/tasks/erase", headers={"X-Fused": "1"}, json={"key": key})
    assert r.status_code == 200, r.text
    assert r.json() == {"ok": True, "key": key, "cancelled": 1,
                        "erased_transcript": False, "removed": 0}
    assert _tasks(client) == []


def test_erasing_never_reaches_past_a_session_file(projects_dir):
    """`..` is not a glob pattern, it is a path: `PROJECTS_DIR/*/..` is the
    projects root, and an unguarded rmtree there is every Claude project on
    the machine (bugbot, PR #1049). The helper refuses the id shape outright,
    and separately refuses any target that is not `<a project dir>/<id>[.jsonl]`
    — and a refusal COUNTS, so the endpoint cannot call it a delete."""
    proj = projects_dir / "-p"
    proj.mkdir()
    (proj / "other.jsonl").write_text("{}\n")
    for bad in ("..", ".", "../..", "-p/other", "*"):
        assert tasks_mod._erase_session_files(bad, None) == (0, False, 0, 1)
    # A row path that points OUTSIDE the tree (or at a project dir, or the
    # root) is refused even when the id itself is fine.
    outside = projects_dir.parent / "elsewhere.jsonl"
    outside.write_text("{}\n")
    assert tasks_mod._erase_session_files("sess-x", str(outside)) == (0, False, 0, 1)
    assert tasks_mod._erase_session_files("sess-x", str(proj)) == (0, False, 0, 1)
    assert tasks_mod._erase_session_files("sess-x", str(projects_dir)) == (0, False, 0, 1)
    assert outside.exists() and proj.exists() and (proj / "other.jsonl").exists()
    # Nothing on disk for this id at all: nothing removed, nothing refused —
    # a schedule-only task erases cleanly.
    assert tasks_mod._erase_session_files("sess-none", None) == (0, False, 0, 0)


def test_a_refused_file_is_not_a_deleted_task(client, projects_dir, state_dir):
    """A transcript whose leaf is a symlink out of the tree is refused — and the
    endpoint answers 500, forgets nothing, tombstones nothing (review, PR
    #1049: a skip used to come back as a 200 with the row gone)."""
    real = projects_dir.parent / "kept.jsonl"
    real.write_text(json.dumps(_user("hi", T9)) + "\n")
    proj = projects_dir / "-encoded-sess-a"
    proj.mkdir()
    (proj / "sess-a.jsonl").symlink_to(real)
    assert [t["key"] for t in _tasks(client)] == ["sess-a"]
    r = client.post("/api/tasks/erase", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert r.status_code == 500, r.text
    assert real.exists() and (proj / "sess-a.jsonl").exists()
    assert not (state_dir / "deleted.json").exists() or \
        "sess-a" not in json.loads((state_dir / "deleted.json").read_text())
    assert [t["key"] for t in _tasks(client)] == ["sess-a"]


def test_a_symlinked_project_dir_is_still_ours(client, projects_dir):
    """A PROJECT DIR that is a symlink out of the tree is somebody's real setup
    (the docstring has always said so): its session files are erased, because
    the parent is compared by the project dir's own realpath, not by depth
    under the root (review, PR #1049 — these used to be refused)."""
    real_dir = projects_dir.parent / "real-proj"
    real_dir.mkdir()
    (real_dir / "sess-a.jsonl").write_text(json.dumps(_user("hi", T9)) + "\n")
    (projects_dir / "-encoded-sess-a").symlink_to(real_dir)
    assert [t["key"] for t in _tasks(client)] == ["sess-a"]
    r = client.post("/api/tasks/erase", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert r.status_code == 200, r.text
    assert r.json()["removed"] == 1 and r.json()["erased_transcript"] is True
    assert not (real_dir / "sess-a.jsonl").exists()
    assert real_dir.exists()  # the dir itself is not a session file


def test_a_file_that_will_not_go_is_not_a_deleted_task(
        client, projects_dir, state_dir, monkeypatch):
    """OSError on the remove used to be logged and then reported as a 200 with
    the key tombstoned — a "permanent" delete that left the transcript on disk
    to revive the row later (bugbot, PR #1049). Now it is a 500, nothing is
    forgotten, and the row stays."""
    path = _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])

    def refuse(_path):
        raise OSError("busy")

    monkeypatch.setattr(tasks_mod.os, "remove", refuse)
    r = client.post("/api/tasks/erase", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert r.status_code == 500, r.text
    assert "could not remove 1 file" in r.json()["detail"]
    assert path.exists()
    assert not (state_dir / "deleted.json").exists() or \
        "sess-a" not in json.loads((state_dir / "deleted.json").read_text())
    assert [t["key"] for t in _tasks(client)] == ["sess-a"]


def test_a_sidecar_that_will_not_go_leaves_the_transcript_and_the_row(
        client, projects_dir, monkeypatch):
    """The transcript is what makes the row a task, so it goes LAST and nothing
    goes after a refusal: a stuck sidecar leaves the conversation on disk, the
    row on the page and the retry possible — not a vanished task with orphaned
    files beside where it was (bugbot, PR #1049)."""
    path = _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    sidecar = path.parent / "sess-a"
    sidecar.mkdir()
    (sidecar / "subagent.jsonl").write_text("{}\n")

    real_rmtree = tasks_mod.shutil.rmtree

    def refuse(_path):
        raise OSError("busy")

    monkeypatch.setattr(tasks_mod.shutil, "rmtree", refuse)
    r = client.post("/api/tasks/erase", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert r.status_code == 500, r.text
    assert path.exists() and sidecar.exists()
    assert [t["key"] for t in _tasks(client)] == ["sess-a"]
    # With the sidecar removable again, the retry finishes the job. (Only
    # rmtree is put back — `monkeypatch.undo()` would also drop the fixtures
    # that point PROJECTS_DIR at the tmp tree.)
    monkeypatch.setattr(tasks_mod.shutil, "rmtree", real_rmtree)
    r = client.post("/api/tasks/erase", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert r.status_code == 200, r.text
    assert not path.exists() and not sidecar.exists()


def test_erasing_a_task_that_is_not_there_is_a_404(client):
    assert client.post("/api/tasks/erase", headers={"X-Fused": "1"},
                       json={"key": "nope"}).status_code == 404


def test_erasing_without_a_key_is_a_400(client):
    assert client.post("/api/tasks/erase", headers={"X-Fused": "1"},
                       json={"key": "  "}).status_code == 400


# ----------------------------------------------------------------- the unread


def test_marking_one_message_read_leaves_the_older_one_unread(client,
                                                              projects_dir,
                                                              state_dir):
    """Clicking MSG-003 says nothing about the MSG-002 the user scrolled past.
    A moving watermark would swallow it silently, which is the one failure
    unread exists to prevent."""
    _already_using(state_dir)
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("one", T9, uuid="u1"),
        _user("two", T10, uuid="u2"),
        _user("three", T11, uuid="u3"),
    ])
    assert _by_key(client)["sess-a"]["unread"] == 3

    r = client.post("/api/tasks/read", headers={"X-Fused": "1"},
                    json={"key": "sess-a", "message_id": "MSG-003"})
    assert r.status_code == 200
    assert r.json() == {"ok": True, "unread": 2}

    messages = client.get("/api/tasks/sess-a/messages").json()["messages"]
    read = {m["message_id"]: m["unread"] for m in messages}
    assert read == {"MSG-003": False, "MSG-002": True, "MSG-001": True}
    assert _by_key(client)["sess-a"]["unread"] == 2


def test_reading_a_thread_through_clears_it(client, projects_dir, state_dir):
    _already_using(state_dir)
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("one", T9, uuid="u1"), _user("two", T10, uuid="u2")])
    for message_id in ("MSG-001", "MSG-002"):
        client.post("/api/tasks/read", headers={"X-Fused": "1"},
                    json={"key": "sess-a", "message_id": message_id})
    task = _by_key(client)["sess-a"]
    assert task["unread"] == 0
    assert all(m["unread"] is False for m in task["messages"])


def test_a_future_message_is_not_unread(client, projects_dir, state_dir):
    """A task scheduled for tomorrow has no response to have missed."""
    _already_using(state_dir)
    _write_transcript(projects_dir, "sess-a", "/p", [_user("one", T9,
                                                           uuid="u1")])
    _seed_schedule([_entry("e1", "later", T12, claude_session_id="sess-a")])
    client.post("/api/tasks/read", headers={"X-Fused": "1"}, json={"key": "sess-a",
                                         "message_id": "MSG-001"})
    task = _by_key(client)["sess-a"]
    assert task["message_count"] == 2
    assert task["unread"] == 0


def test_day_one_is_quiet_and_only_what_arrives_after_it_is_unread(
        client, projects_dir, state_dir):
    """Unread means "arrived since I started using this", not "exists". A store
    that has never existed would otherwise light up every row on the machine,
    which is a badge on everything and therefore a badge that means nothing."""
    records = [_user(f"message {n}", f"2026-08-16T0{n}:00:00Z", uuid=f"u{n}")
               for n in range(1, 10)] + [_user("message 10", T10, uuid="u10")]
    path = _write_transcript(projects_dir, "sess-a", "/p", records)

    task = _by_key(client)["sess-a"]
    assert task["message_count"] == 10
    assert task["unread"] == 0
    assert all(m["unread"] is False for m in task["messages"])
    assert tasks_store.initialized(tasks_store.read_state())

    with open(path, "a", encoding="utf-8") as f:
        f.write(json.dumps(_user("message 11", T11, uuid="u11")) + "\n")
    task = _by_key(client)["sess-a"]
    assert task["message_count"] == 11
    assert task["unread"] == 1
    assert task["messages"][0]["message_id"] == "MSG-011"
    assert task["messages"][0]["unread"] is True
    assert task["messages"][1]["unread"] is False


def test_the_baseline_is_stamped_once_and_never_moves(client, projects_dir,
                                                      state_dir):
    """A later run must not re-stamp: that would silently mark unread things
    read, which is the failure the baseline exists to avoid the reverse of."""
    path = _write_transcript(projects_dir, "sess-a", "/p",
                             [_user("one", T9, uuid="u1")])
    _by_key(client)
    stamped = json.loads((state_dir / "read.json").read_text())[
        tasks_store.INIT_KEY]

    with open(path, "a", encoding="utf-8") as f:
        f.write(json.dumps(_user("two", T10, uuid="u2")) + "\n")
    for _ in range(3):
        tasks = _by_key(client)
    assert tasks["sess-a"]["unread"] == 1
    assert json.loads((state_dir / "read.json").read_text())[
        tasks_store.INIT_KEY] == stamped


def test_a_task_that_appears_after_the_baseline_is_unread(client,
                                                          projects_dir):
    """The baseline is a per-task floor, not one global clock, so a session
    created afterwards has its first message land unread."""
    _write_transcript(projects_dir, "old", "/p", [_user("old", T9, uuid="u1")])
    assert _by_key(client)["old"]["unread"] == 0

    _write_transcript(projects_dir, "new", "/p", [_user("new", T10, uuid="u2")])
    tasks = _by_key(client)
    assert tasks["new"]["unread"] == 1
    assert tasks["old"]["unread"] == 0


def test_marking_a_whole_task_read_is_one_call(client, projects_dir, state_dir):
    """The List row's own button. Per-message was the only way to clear a task,
    so "I have seen all of this" cost one click per row — 89 of them on the
    longest real thread."""
    _already_using(state_dir)
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user(f"m{n}", f"2026-08-16T0{n}:00:00Z", uuid=f"u{n}")
        for n in range(1, 6)
    ])
    _write_transcript(projects_dir, "sess-b", "/p", [_user("other", T10,
                                                           uuid="ub")])
    assert _by_key(client)["sess-a"]["unread"] == 5

    r = client.post("/api/tasks/read", headers={"X-Fused": "1"}, json={"key": "sess-a", "all": True})
    assert r.status_code == 200
    assert r.json() == {"ok": True, "unread": 0}

    tasks = _by_key(client)
    assert tasks["sess-a"]["unread"] == 0
    assert all(m["unread"] is False for m in tasks["sess-a"]["messages"])
    messages = client.get("/api/tasks/sess-a/messages").json()["messages"]
    assert all(m["unread"] is False for m in messages)
    # ...and only that task. A whole-task mark is still about ONE task.
    assert tasks["sess-b"]["unread"] == 1

    # It lands as the watermark, which is what "all of it" is: one integer, no
    # id list.
    record = json.loads((state_dir / "read.json").read_text())["sess-a"]
    assert record["read_floor"] == 5
    assert record["read_ids"] == []


def test_mark_unread_takes_back_the_newest_message_alone(client, projects_dir,
                                                       state_dir):
    """The rail's right-click "Mark as unread" (owner, 2026-12-11): the newest
    message that has happened reads unread again; the ones before it stay
    read, and a second ask changes nothing."""
    _already_using(state_dir)
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("one", T9, uuid="u1"),
        _user("two", T10, uuid="u2"),
        _user("three", T11, uuid="u3"),
    ])
    client.post("/api/tasks/read", headers={"X-Fused": "1"}, json={"key": "sess-a", "all": True})
    assert _by_key(client)["sess-a"]["unread"] == 0

    r = client.post("/api/tasks/read", headers={"X-Fused": "1"}, json={"key": "sess-a", "unread": True})
    assert r.json() == {"ok": True, "unread": 1}
    messages = client.get("/api/tasks/sess-a/messages").json()["messages"]
    assert {m["message_id"]: m["unread"] for m in messages} == {
        "MSG-003": True, "MSG-002": False, "MSG-001": False}
    assert client.post("/api/tasks/read", headers={"X-Fused": "1"},
                       json={"key": "sess-a", "unread": True}).json() == {"ok": True, "unread": 1}
    # …and it reads again like any other unread message.
    assert client.post("/api/tasks/read", headers={"X-Fused": "1"},
                       json={"key": "sess-a", "all": True}).json() == {"ok": True, "unread": 0}
    # Alone, never with message_id or all.
    assert client.post("/api/tasks/read", headers={"X-Fused": "1"},
                       json={"key": "sess-a", "unread": True, "all": True}).status_code == 400


def test_happened_count_moves_on_news_and_never_on_a_read_mark(
        client, projects_dir, state_dir):
    """D1693: the open-chat reader tells news from a "Mark as unread" by
    `happened_count` — every message that has happened (a pending scheduled
    one has not). A hand-made unread mark leaves it alone; a new message, or
    a scheduled one firing, moves it. On the row and on the pulse alike."""
    _already_using(state_dir)
    path = _write_transcript(projects_dir, "sess-a", "/p", [
        _user("one", T9, uuid="u1"),
        _user("two", T10, uuid="u2"),
    ])
    _seed_schedule([_entry("e1", "later", T12, claude_session_id="sess-a")])
    task = _by_key(client)["sess-a"]
    assert task["message_count"] == 3
    assert task["happened_count"] == 2
    assert _pulse(client)[0]["happened_count"] == 2

    client.post("/api/tasks/read", headers={"X-Fused": "1"}, json={"key": "sess-a", "all": True})
    client.post("/api/tasks/read", headers={"X-Fused": "1"}, json={"key": "sess-a", "unread": True})
    task = _by_key(client)["sess-a"]
    assert task["unread"] == 1
    assert task["happened_count"] == 2, "a hand-made unread mark is no news"

    with open(path, "a", encoding="utf-8") as f:
        f.write(json.dumps(_user("three", T11, uuid="u3")) + "\n")
    assert _by_key(client)["sess-a"]["happened_count"] == 3
    assert _pulse(client)[0]["happened_count"] == 3


def test_mark_unread_keeps_a_middle_message_s_neighbours_read(state_dir):
    """Under the watermark: the floor drops below the message, and the ones
    above it that it covered stay read as ids."""
    tasks_store.mark_read_many("k", ["MSG-001", "MSG-002", "MSG-003", "MSG-004"])
    rec = tasks_store.mark_unread("k", "MSG-002")
    assert rec["read_floor"] == 1
    assert rec["read_ids"] == ["MSG-003", "MSG-004"]
    state = tasks_store.read_state()
    assert not tasks_store.is_read(state, "k", "MSG-002")
    assert tasks_store.read_count(state, "k", 4) == 3


def test_mark_unread_does_not_keep_an_unhappened_message_read(state_dir):
    """A pending message under the floor is not kept read as an id: the
    listing's count already leaves it out as waiting, and counting it read
    too would hide the unread mark (CodeRabbit, PR #2850)."""
    tasks_store.mark_read_many("k", ["MSG-001", "MSG-002"])
    rec = tasks_store.mark_unread("k", "MSG-001", unhappened={"MSG-002"})
    assert rec["read_floor"] == 0
    assert rec["read_ids"] == []
    assert tasks_store.read_count(tasks_store.read_state(), "k", 2) == 0

def test_a_whole_task_mark_leaves_a_pending_message_alone(client, projects_dir,
                                                          state_dir):
    """A message that has not happened has no response to have missed, so it is
    not unread and must not be marked — otherwise it fires already-read and the
    notification is lost silently, which is the one failure unread exists to
    prevent."""
    _already_using(state_dir)
    _write_transcript(projects_dir, "sess-a", "/p", [_user("one", T9,
                                                           uuid="u1")])
    _seed_schedule([_entry("e1", "later", T12, claude_session_id="sess-a")])
    assert _by_key(client)["sess-a"]["unread"] == 1

    assert client.post("/api/tasks/read", headers={"X-Fused": "1"},
                       json={"key": "sess-a", "all": True}
                       ).json() == {"ok": True, "unread": 0}
    record = json.loads((state_dir / "read.json").read_text())["sess-a"]
    # MSG-001 only. The pending MSG-002 is not in the mark at all.
    assert record["read_floor"] == 1
    assert record["read_ids"] == []
    assert not tasks_store.is_read(tasks_store.read_state(), "sess-a",
                                  "MSG-002")


def test_a_whole_task_mark_does_not_reach_a_message_that_arrives_after_it(
        client, projects_dir, state_dir):
    _already_using(state_dir)
    path = _write_transcript(projects_dir, "sess-a", "/p",
                             [_user("one", T9, uuid="u1")])
    client.post("/api/tasks/read", headers={"X-Fused": "1"}, json={"key": "sess-a", "all": True})

    with open(path, "a", encoding="utf-8") as f:
        f.write(json.dumps(_user("two", T10, uuid="u2")) + "\n")
    task = _by_key(client)["sess-a"]
    assert task["unread"] == 1
    assert task["messages"][0]["message_id"] == "MSG-002"


def test_the_per_message_mark_is_unchanged_by_the_whole_task_one(
        client, projects_dir, state_dir):
    """Both live on one endpoint, and the narrow one must stay narrow: clicking
    MSG-003 says nothing about the MSG-002 the user scrolled past."""
    _already_using(state_dir)
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("one", T9, uuid="u1"),
        _user("two", T10, uuid="u2"),
        _user("three", T11, uuid="u3"),
    ])
    assert client.post("/api/tasks/read", headers={"X-Fused": "1"},
                       json={"key": "sess-a", "message_id": "MSG-003"}
                       ).json() == {"ok": True, "unread": 2}
    messages = client.get("/api/tasks/sess-a/messages").json()["messages"]
    assert {m["message_id"]: m["unread"] for m in messages} == {
        "MSG-003": False, "MSG-002": True, "MSG-001": True}

    # And the whole-task ask then clears what is left, in one request.
    assert client.post("/api/tasks/read", headers={"X-Fused": "1"},
                       json={"key": "sess-a", "all": True}
                       ).json() == {"ok": True, "unread": 0}


def test_marking_a_whole_task_read_before_day_one_marks_nothing(client,
                                                                projects_dir,
                                                                state_dir):
    """Nothing is unread until the baseline is stamped, so there is nothing for
    this to clear — and it must not write a floor that would then hide the first
    message that genuinely arrives."""
    path = _write_transcript(projects_dir, "sess-a", "/p",
                             [_user("one", T9, uuid="u1")])
    assert client.post("/api/tasks/read", headers={"X-Fused": "1"},
                       json={"key": "sess-a", "all": True}
                       ).json() == {"ok": True, "unread": 0}
    # Nothing to mark and nothing marked — the store is not even created.
    assert "sess-a" not in tasks_store.read_state()
    assert not (state_dir / "read.json").exists()

    _by_key(client)  # stamps the baseline
    with open(path, "a", encoding="utf-8") as f:
        f.write(json.dumps(_user("two", T10, uuid="u2")) + "\n")
    assert _by_key(client)["sess-a"]["unread"] == 1


def test_the_read_endpoint_refuses_nonsense(client):
    bad = client.post("/api/tasks/read", headers={"X-Fused": "1"}, json={"key": "s", "message_id": "12"})
    assert bad.status_code == 400
    assert "MSG-nnn" in bad.json()["detail"]
    assert client.post("/api/tasks/read", headers={"X-Fused": "1"},
                       json={"key": "  ", "message_id": "MSG-001"}
                       ).status_code == 400
    # Neither field is a client bug, not a licence to clear a whole thread.
    missing = client.post("/api/tasks/read", headers={"X-Fused": "1"}, json={"key": "s"})
    assert missing.status_code == 400
    assert "message_id" in missing.json()["detail"]
    # ...and so is asking for both at once.
    both = client.post("/api/tasks/read", headers={"X-Fused": "1"},
                       json={"key": "s", "message_id": "MSG-001", "all": True})
    assert both.status_code == 400
    assert client.post("/api/tasks/read", headers={"X-Fused": "1"},
                       json={"key": " ", "all": True}).status_code == 400


def test_marking_a_whole_task_that_no_longer_exists_is_not_an_error(client,
                                                                    state_dir):
    r = client.post("/api/tasks/read", headers={"X-Fused": "1"}, json={"key": "gone", "all": True})
    assert r.status_code == 200
    assert r.json() == {"ok": True, "unread": 0}
    # A whole-task mark is DEFINED by a thread, so with no thread there is
    # nothing to write — not even a record for the key that was asked about.
    assert "gone" not in tasks_store.read_state()
    assert not (state_dir / "read.json").exists()


def test_marking_a_task_that_no_longer_exists_is_not_an_error(client):
    r = client.post("/api/tasks/read", headers={"X-Fused": "1"},
                    json={"key": "gone", "message_id": "MSG-001"})
    assert r.status_code == 200
    assert r.json() == {"ok": True, "unread": 0}


# ------------------------------------------------------------------ the cache


def test_a_growing_transcript_is_read_incrementally(client, projects_dir):
    """Transcripts are append-only, so a poll pays for the turn that happened
    since — not for the file again."""
    path = _write_transcript(projects_dir, "sess-a", "/p",
                             [_user("one", T9, uuid="u1")])
    assert _by_key(client)["sess-a"]["message_count"] == 1

    with open(path, "a", encoding="utf-8") as f:
        f.write(json.dumps(_user("two", T10, uuid="u2")) + "\n")
    task = _by_key(client)["sess-a"]
    assert task["message_count"] == 2
    assert task["messages"][0]["body"] == "two"

    # A half-written line is re-read whole on the next poll rather than dropped.
    with open(path, "a", encoding="utf-8") as f:
        f.write('{"type": "user", "timestamp": "2026-08-16T13:00:00Z", '
                '"uuid": "u3", "message": {"role": "user", "cont')
    assert _by_key(client)["sess-a"]["message_count"] == 2
    with open(path, "a", encoding="utf-8") as f:
        f.write('ent": [{"type": "text", "text": "three"}]}}\n')
    task = _by_key(client)["sess-a"]
    assert task["message_count"] == 3
    assert task["messages"][0]["body"] == "three"


def test_a_replaced_transcript_is_re_read_from_the_top(client, projects_dir):
    path = _write_transcript(projects_dir, "sess-a", "/p", [
        _user("one", T9, uuid="u1"), _user("two", T10, uuid="u2")])
    assert _by_key(client)["sess-a"]["message_count"] == 2

    _write_transcript(projects_dir, "sess-a", "/p", [_user("only", T9)],
                      encoded=os.path.basename(os.path.dirname(str(path))))
    task = _by_key(client)["sess-a"]
    assert task["message_count"] == 1
    assert task["messages"][0]["body"] == "only"


# ------------------------------------------------- a run that is asking
# `needs_attention` is the status above In Progress: the run is in flight and it
# has raised a permission or question card nobody has answered, which is the one
# kind of in-flight that never ends on its own. The server decides it (nothing
# else can — the fact lives in the run dir, not in the store or the transcript),
# and these hold the three halves of that: the SCAN that finds it, the
# PRECEDENCE that puts it above In Progress, and the ORDER that puts it on top.


class _FakeAgent:
    """The parts of the claude template's agent.py this router reads.

    A stand-in rather than the real module because the real one is a TEMPLATE
    (outside the package's import graph by design, SPEC PY-15) reached through
    `claude_spawn.load_agent()`, and because what is being tested is what the
    router does with the answers — not agent.py's own parsing, which has its own
    suite."""

    ANSWERABLE_TOOL = "AskUserQuestion"

    def __init__(self, runs_dir, runs, alive=()):
        self.RUNS = str(runs_dir)
        self._runs = runs           # name -> list of permission dicts
        self._alive_set = set(alive)
        self.cancelled: list[str] = []
        #: `(run_id, interrupt_first)` per `_cancel` call.
        self.cancel_calls: list[tuple[str, bool]] = []
        #: Runs whose process survives a kill — the fake's way of saying the
        #: signal did not land.
        self.stubborn: set[str] = set()

    def _cancel(self, run_id, interrupt_first=True, queued=False):
        """The Stop button's action, faked: the card is denied and the process
        is gone, which is what the real one does to the runs tree."""
        self.cancelled.append(run_id)
        self.cancel_calls.append((run_id, interrupt_first))
        if run_id not in self.stubborn:
            self._alive_set.discard(run_id)
        for perm in self._runs.get(run_id, []):
            perm["decision"] = "cancelled"
        return {"cancelled": run_id}

    def _permissions(self, run_dir):
        return self._runs.get(os.path.basename(run_dir), [])

    def _alive(self, run_dir):
        return os.path.basename(run_dir) in self._alive_set

    def _session_from_out(self, run_dir):
        return ""

    def _perm_dir(self, run_dir):
        return os.path.join(run_dir, "perm")

    def _tool_detail(self, name, inp):
        return str((inp or {}).get("command") or "")


def _stage_run(runs_dir, name, session_id, resumed_from=""):
    d = runs_dir / name
    d.mkdir(parents=True, exist_ok=True)
    (d / "meta.json").write_text(json.dumps({"file": "/p",
                                             "resumed_from": resumed_from}))
    if session_id:
        (d / "session").write_text(session_id)
    return d


@pytest.fixture()
def parked(tmp_path, monkeypatch):
    """Install a fake runs tree, and hand back a function that fills it in."""
    runs = tmp_path / "runs"
    runs.mkdir()

    def install(per_run, alive):
        agent = _FakeAgent(runs, per_run, alive)
        monkeypatch.setattr(tasks_mod, "_agent_module", lambda: agent)
        return agent

    install.dir = runs
    return install


def _running(projects_dir):
    """A task whose turn is genuinely in flight — the state `needs_attention`
    refines. Without this it would read In Progress from nothing and the
    precedence under test would be untestable."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("go", _near_now(-10), uuid="u1"),
    ])
    _seed_schedule([_entry("e1", "go", _near_now(-30), state=schedule.SENT,
                           fired=_near_now(-30), claude_session_id="sess-a")])


def test_a_run_parked_on_a_card_needs_attention_not_in_progress(
        client, projects_dir, parked):
    """The whole feature in one row. In Progress is a true sentence about a
    parked run and a useless one: it is the sentence a reader waits out, and
    this run will still be sitting there tomorrow."""
    _running(projects_dir)
    _stage_run(parked.dir, "r-1", "sess-a")
    parked({"r-1": [{"id": "p1", "tool": "Bash", "decision": "",
                     "input": {"command": "rm -rf build"}}]}, alive={"r-1"})

    task = _by_key(client)["sess-a"]
    assert task["status"] == "needs_attention"
    assert task["blocked_reason"] == "permission"
    assert task["attention"] == {"tool": "Bash", "summary": "rm -rf build"}


def test_answering_the_card_gives_the_run_back_to_in_progress(
        client, projects_dir, parked):
    """Nothing is remembered and nothing has to be undone: the decision files
    are read on every poll, so answering a card is a row that has already moved
    by the next one."""
    _running(projects_dir)
    _stage_run(parked.dir, "r-1", "sess-a")
    parked({"r-1": [{"id": "p1", "tool": "Bash", "decision": "allow",
                     "input": {"command": "rm -rf build"}}]}, alive={"r-1"})

    task = _by_key(client)["sess-a"]
    assert task["status"] == "in_progress"
    assert task["attention"] is None
    assert task["blocked_reason"] == ""


def test_a_question_card_is_a_question_and_says_what_it_asked(
        client, projects_dir, parked):
    """AskUserQuestion is the one card that is not an approval, and the row says
    so — "AskUserQuestion" alone names the machinery rather than the ask."""
    _running(projects_dir)
    _stage_run(parked.dir, "r-1", "sess-a")
    parked({"r-1": [{"id": "q1", "tool": "AskUserQuestion", "decision": "",
                     "input": {"questions": [{"question": "Ship it?"}]}}]},
           alive={"r-1"})

    task = _by_key(client)["sess-a"]
    assert task["status"] == "needs_attention"
    assert task["blocked_reason"] == "question"
    assert task["attention"]["summary"] == "Ship it?"


def test_a_card_in_a_DEAD_run_is_not_waiting_on_anybody(
        client, projects_dir, parked):
    """A dead process cannot be unblocked and its last card sits in the run dir
    for ever. A row for it would be a lane that only ever fills up, with an Open
    button onto a conversation nobody can answer."""
    _running(projects_dir)
    _stage_run(parked.dir, "r-1", "sess-a")
    parked({"r-1": [{"id": "p1", "tool": "Bash", "decision": "", "input": {}}]},
           alive=set())

    assert _by_key(client)["sess-a"]["status"] == "in_progress"


def test_the_run_is_found_by_either_spelling_of_its_session(
        client, projects_dir, parked):
    """A run knows the session it RESUMED and the one the CLI minted for it, and
    either can be the id a task row carries. Matching on one is how a parked run
    goes unnoticed for exactly the runs that forked."""
    _running(projects_dir)
    _stage_run(parked.dir, "r-1", "", resumed_from="sess-a")
    parked({"r-1": [{"id": "p1", "tool": "Bash", "decision": "", "input": {}}]},
           alive={"r-1"})

    assert _by_key(client)["sess-a"]["status"] == "needs_attention"


def test_a_hand_typed_chat_parked_on_a_card_is_not_done(
        client, projects_dir, parked):
    """No schedule entry, no busy registry entry, and a transcript that has
    gone quiet — every signal rule 1 checks says this run stopped. Only
    `_parked_runs` knows a live process is still sitting on an unanswered
    card, and that has to be enough on its own or the row files as `done` and
    sinks under recency instead of hoisting to the top as waiting."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("go", _near_now(-10), uuid="u1"),
    ])
    _stage_run(parked.dir, "r-1", "sess-a")
    parked({"r-1": [{"id": "p1", "tool": "Bash", "decision": "",
                     "input": {"command": "rm -rf build"}}]}, alive={"r-1"})

    task = _by_key(client)["sess-a"]
    assert task["status"] == "needs_attention"
    assert task["blocked_reason"] == "permission"


def test_a_stale_ok_entry_does_not_outrank_a_still_parked_run(client,
                                                              projects_dir,
                                                              parked):
    """`parked` only ever describes a LIVE process (see `_parked_runs`), so it
    is authoritative on its own: a schedule entry that already recorded
    `turn="ok"` is a stale fact once a new card has parked the same run, and
    the row cannot read `done` while an actual process is still sitting there
    waiting for an answer."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([_entry("e1", "x", T12, state=schedule.SENT, fired=T12,
                           turn="ok", claude_session_id="sess-a")])
    _stage_run(parked.dir, "r-1", "sess-a")
    parked({"r-1": [{"id": "p1", "tool": "Bash", "decision": "", "input": {}}]},
           alive={"r-1"})

    assert _by_key(client)["sess-a"]["status"] == "needs_attention"


# ------------------------------------- a reply that ended with work still going
# A turn that ends with a `run_in_background` Bash (or a background Agent, or a
# Monitor) still running leaves an idle registry row and a finished transcript,
# while the session host stays up for that work. The STATUS reads the messages
# as ever (`done`) — that work may be a dev server that never ends — and the row
# says it separately, as `background_jobs` (`_hosted_runs`). Staged as the
# host leaves it: `host.json`, the CLI's `pid`, `out.jsonl`, and the CLI's own
# registry file.


def _dead_pid():
    import subprocess
    proc = subprocess.Popen(["true"])
    proc.wait()
    return proc.pid


class _HostedAgent(_FakeAgent):
    """`_FakeAgent` plus the real agent's `_host_alive`, so a staged
    `host.json` is read exactly as the host's own callers read it."""

    def _host_alive(self, run_dir):
        from fused_render.claude_agent import agent_module
        return agent_module()._host_alive(run_dir)


def _bg_row(tasks):
    """The CLI's background list; a task is an id, `(id, description)` or
    `(id, description, task_type)`."""
    def one(t):
        if isinstance(t, str):
            return {"task_id": t}
        row = {"task_id": t[0], "description": t[1]}
        if len(t) > 2:
            row["task_type"] = t[2]
        return row
    return {"type": "system", "subtype": "background_tasks_changed",
            "tasks": [one(t) for t in tasks]}


def _append(run, row):
    with open(run / "out.jsonl", "a", encoding="utf-8") as fh:
        fh.write(json.dumps(row) + "\n")


def _stage_hosted(runs_dir, name, session_id, tasks, host_pid,
                  cli_pid=None):
    """A run whose reply has ENDED (a trailing `result`), with the CLI's
    background list as `tasks`, a `host.json` naming `host_pid`, and the CLI's
    own pid in `run_dir/pid`."""
    d = _stage_run(runs_dir, name, session_id)
    rows = [{"type": "system", "subtype": "init", "session_id": session_id},
            {"type": "assistant", "message": {"content": [
                {"type": "text", "text": "started it in the background"}]}},
            _bg_row(tasks),
            {"type": "result", "subtype": "success"}]
    (d / "out.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows))
    if host_pid is not None:
        (d / "host.json").write_text(json.dumps({"pid": host_pid}))
    (d / "pid").write_text(str(os.getpid() if cli_pid is None else cli_pid))
    return d


@pytest.fixture()
def registry(tmp_path, monkeypatch):
    """Claude Code's live registry, read by the real watcher: `hold(sid, pid)`
    writes the CLI's `sessions/<pid>.json` (status idle — the reply is over)
    and ticks it in."""
    sessions = tmp_path / "claude-sessions"
    sessions.mkdir()
    monkeypatch.setattr(tasks_watch, "SESSIONS_DIR", str(sessions))
    tasks_watch.reset()

    def hold(sid, pid=None):
        pid = os.getpid() if pid is None else pid
        (sessions / f"{pid}.json").write_text(json.dumps(
            {"pid": pid, "sessionId": sid, "cwd": "/p", "status": "idle"}))
        tasks_watch.tick()

    yield hold
    tasks_watch.reset()


def _replied(projects_dir):
    """A hand-typed chat whose reply is in and long over."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("sleep 30 in the background", T9, uuid="u1"),
        _assistant("Started it.", T9),
    ])


def _install_hosted(monkeypatch, runs_dir, per_run=None, alive=()):
    agent = _HostedAgent(runs_dir, per_run or {}, alive)
    monkeypatch.setattr(tasks_mod, "_agent_module", lambda: agent)
    return agent


def test_background_work_is_a_caption_not_a_status(
        client, projects_dir, parked, monkeypatch, registry):
    """Status stays `done` — a `run_in_background` dev server never ends, and
    a row that could never leave In Progress would never fire anything waiting
    on `done` — and the row says the work is there."""
    _replied(projects_dir)
    _stage_hosted(parked.dir, "r-1", "sess-a", ["bash_1"], os.getpid())
    _install_hosted(monkeypatch, parked.dir)
    registry("sess-a")
    task = _by_key(client)["sess-a"]
    assert task["status"] == "done"
    assert task["live"] is False
    # Exactly what the row's Stop hands the agent's `task_stop`: the run dir's
    # name and the CLI's own task id.
    assert task["background_jobs"] == {
        "count": 1, "run_id": "r-1", "jobs": [{"id": "bash_1", "title": "", "agent": False}]}


def test_the_pulse_ships_a_done_rows_held_background_jobs(
        client, projects_dir, parked, monkeypatch, registry):
    """The sidebar cannot apply the Tasks page's "live job = running" rule
    unless the pulse carries the job list."""
    _replied(projects_dir)
    _stage_hosted(parked.dir, "r-1", "sess-a", ["bash_1"], os.getpid())
    _install_hosted(monkeypatch, parked.dir)
    registry("sess-a")
    row = _pulse(client)[0]
    assert row["status"] == "done"
    assert row["background_jobs"] == {
        "count": 1, "run_id": "r-1", "jobs": [{"id": "bash_1", "title": "", "agent": False}]}


def test_background_work_under_a_dead_host_does_not_count(
        client, projects_dir, parked, monkeypatch, registry):
    """The host's `background_tasks_changed` row outlives the host, and a
    stale row must not caption the task for ever."""
    _replied(projects_dir)
    run = _stage_hosted(parked.dir, "r-1", "sess-a", ["bash_1"], _dead_pid())
    _install_hosted(monkeypatch, parked.dir)
    registry("sess-a")
    assert _by_key(client)["sess-a"]["background_jobs"] is None

    # …and no host.json at all is the same answer.
    (run / "host.json").unlink()
    assert _by_key(client)["sess-a"]["background_jobs"] is None


# ------------------------------------------------- a run that died mid-turn
# The host killed with the app, a `kill -9`, an OOM: no `exited` event (the
# host is what would have posted it), no error row in the transcript (the CLI
# is what would have written it). The row read `done` with no reply under it
# within ten seconds, while the chat still said "Running outside this app"
# (Sina, 2026-10-31). What is left on disk is the run dir: a dead pid and an
# `out.jsonl` that never reached the `result` row every turn ends on.


def _asked_and_nothing_came(projects_dir):
    """A hand-typed chat whose prompt is on file and nothing answered it."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("refactor the loader", T9, uuid="u1")])


def _stage_dead(runs_dir, name, session_id, rows, pid=None, cancelled=False):
    """A run dir as a process leaves it: `out.jsonl` holding `rows`, the CLI's
    pid in `pid` (a dead one unless given), and the Stop button's marker when
    `cancelled`."""
    d = _stage_run(runs_dir, name, session_id)
    (d / "out.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows))
    (d / "pid").write_text(str(_dead_pid() if pid is None else pid))
    if cancelled:
        (d / "cancelled").write_text("")
    return d


_INIT = {"type": "system", "subtype": "init", "session_id": "sess-a"}
_ECHO = {"type": "user", "message": {"role": "user", "content": [
    {"type": "text", "text": "refactor the loader"}]}}
_TOOL = {"type": "assistant", "message": {"role": "assistant", "content": [
    {"type": "tool_use", "name": "Bash", "input": {"command": "make"}}]}}
_RESULT = {"type": "result", "subtype": "success"}


def test_a_run_that_died_mid_turn_is_blocked_not_done(
        client, projects_dir, parked, monkeypatch):
    _asked_and_nothing_came(projects_dir)
    _stage_dead(parked.dir, "r-1", "sess-a", [_INIT, _ECHO, _TOOL,
                                             # a subagent's rows are not this
                                             # conversation's turn
                                             {"type": "result",
                                              "parent_tool_use_id": "t1"}])
    _install_hosted(monkeypatch, parked.dir)
    task = _by_key(client)["sess-a"]
    assert task["status"] == "blocked"
    assert task["failed"] is True
    assert task["blocked_reason"] == "failed"
    assert task["messages"][-1]["turn"] == "error"
    # The thread reads the same word as the row.
    thread = client.get("/api/tasks/sess-a/messages").json()["messages"]
    assert thread[-1]["turn"] == "error"


def test_a_run_that_finished_its_turn_before_dying_is_not_broken(
        client, projects_dir, parked, monkeypatch):
    """The ordinary end of every chat: the reply landed, the process went
    away later (the app quit, the host reaped). `result` closes the turn."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("refactor the loader", T9, uuid="u1"),
        _assistant("Done.", T9)])
    _stage_dead(parked.dir, "r-1", "sess-a", [_INIT, _ECHO, _TOOL, _RESULT,
                                             {"type": "command_lifecycle"}])
    _install_hosted(monkeypatch, parked.dir)
    task = _by_key(client)["sess-a"]
    assert task["status"] == "done"
    assert task["failed"] is False


def test_a_stopped_run_is_not_a_broken_one(client, projects_dir, parked,
                                           monkeypatch):
    """Stop kills the process before `result` too; its marker is the
    difference, and a stopped turn reads as it always did."""
    _asked_and_nothing_came(projects_dir)
    _stage_dead(parked.dir, "r-1", "sess-a", [_INIT, _ECHO, _TOOL],
                cancelled=True)
    _install_hosted(monkeypatch, parked.dir)
    assert _by_key(client)["sess-a"]["status"] == "done"


def test_a_prompt_answered_since_outvotes_an_old_dead_run(
        client, projects_dir, parked, monkeypatch):
    """A terminal resume, a later run under another id: the newest prompt HAS
    a reply, so whatever the dead run dir says, nothing is broken."""
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("refactor the loader", T9, uuid="u1"),
        _assistant("Done it from the terminal.", T10)])
    _stage_dead(parked.dir, "r-1", "sess-a", [_INIT, _ECHO, _TOOL])
    _install_hosted(monkeypatch, parked.dir)
    assert _by_key(client)["sess-a"]["status"] == "done"


def test_only_the_sessions_newest_run_decides(client, projects_dir, parked,
                                              monkeypatch):
    """An older run that died is history: the turn after it ran in a newer
    run, and that one is alive (or finished) — not broken."""
    _asked_and_nothing_came(projects_dir)
    _stage_dead(parked.dir, "r-1", "sess-a", [_INIT, _ECHO, _TOOL])
    _stage_dead(parked.dir, "r-2", "sess-a", [_INIT, _ECHO, _TOOL],
                pid=os.getpid())
    _install_hosted(monkeypatch, parked.dir, alive=("r-2",))
    assert _by_key(client)["sess-a"]["status"] != "blocked"


def test_a_run_still_spawning_has_not_died(client, projects_dir, parked,
                                           monkeypatch):
    """No `pid` file yet is a process being created, not one that is gone."""
    _asked_and_nothing_came(projects_dir)
    d = _stage_run(parked.dir, "r-1", "sess-a")
    (d / "out.jsonl").write_text("")
    _install_hosted(monkeypatch, parked.dir)
    assert _by_key(client)["sess-a"]["status"] != "blocked"


def test_a_live_host_pid_is_not_enough_without_its_claude(
        client, projects_dir, parked, monkeypatch, registry):
    """PID REUSE: `host.json` survives a reboot or a SIGKILL and an unrelated
    process can own its pid. The run's own `claude` has to be in the live
    registry under this session too."""
    _replied(projects_dir)
    _stage_hosted(parked.dir, "r-1", "sess-a", ["bash_1"], os.getpid(),
                  cli_pid=_dead_pid())
    _install_hosted(monkeypatch, parked.dir)
    registry("sess-a")  # held by another pid than the run's
    assert _by_key(client)["sess-a"]["background_jobs"] is None


def test_the_caption_clears_when_the_background_list_empties(
        client, projects_dir, parked, monkeypatch, registry):
    _replied(projects_dir)
    run = _stage_hosted(parked.dir, "r-1", "sess-a", ["bash_1"], os.getpid())
    _install_hosted(monkeypatch, parked.dir)
    registry("sess-a")
    assert _by_key(client)["sess-a"]["background_jobs"] is not None

    # Read incrementally: unrelated rows in between change nothing…
    _append(run, {"type": "system", "subtype": "task_progress"})
    assert _by_key(client)["sess-a"]["background_jobs"] is not None
    # …and the newest list decides.
    _append(run, _bg_row([]))
    task = _by_key(client)["sess-a"]
    assert task["background_jobs"] is None
    assert task["status"] == "done"


def test_a_background_job_says_whether_it_is_a_subagent(
        client, projects_dir, parked, monkeypatch, registry):
    """`agent` is the CLI's `task_type == "local_agent"`: the UI holds the
    "Task finished" notice for a background subagent, never for a dev server
    or a Monitor."""
    _replied(projects_dir)
    _stage_hosted(parked.dir, "r-1", "sess-a",
                  [("a1", "research", "local_agent"),
                   ("b1", "dev server", "local_bash"),
                   ("m1", "watch", "monitor_mcp")], os.getpid())
    _install_hosted(monkeypatch, parked.dir)
    registry("sess-a")
    jobs = _by_key(client)["sess-a"]["background_jobs"]["jobs"]
    assert {j["id"]: j["agent"] for j in jobs} == {
        "a1": True, "b1": False, "m1": False}


def test_background_jobs_name_every_job_and_follow_the_newest_list(
        client, projects_dir, parked, monkeypatch, registry):
    """The badge counts and names what the CLI's NEWEST list holds — "2 jobs
    running" with both descriptions — and a Stop that ends one of them (the
    CLI re-sends the list without it) drops it to one."""
    _replied(projects_dir)
    run = _stage_hosted(parked.dir, "r-1", "sess-a",
                        [("b1", "npm run dev"), ("b2", "sleep 900")],
                        os.getpid())
    _install_hosted(monkeypatch, parked.dir)
    registry("sess-a")
    jobs = _by_key(client)["sess-a"]["background_jobs"]
    assert jobs == {"count": 2, "run_id": "r-1",
                    "jobs": [{"id": "b1", "title": "npm run dev", "agent": False},
                             {"id": "b2", "title": "sleep 900", "agent": False}]}

    _append(run, _bg_row([("b1", "npm run dev")]))
    jobs = _by_key(client)["sess-a"]["background_jobs"]
    assert jobs["count"] == 1
    assert [j["id"] for j in jobs["jobs"]] == ["b1"]


def test_a_cold_read_of_a_long_run_parses_only_its_tail(
        client, projects_dir, parked, monkeypatch, registry):
    """A background Agent streams rows into `out.jsonl` for hours, and a cold
    memo (first sight, a server restart) used to parse the whole file on the
    request thread. Only the tail is read now, from the first whole row — the
    CLI re-sends its full list on every change, so the newest one is there."""
    _replied(projects_dir)
    run = _stage_hosted(parked.dir, "r-1", "sess-a", ["old_job"], os.getpid())
    for i in range(200):
        _append(run, {"type": "system", "subtype": "task_progress",
                      "description": f"line {i} " + "x" * 80})
    _append(run, _bg_row([("b1", "npm run dev")]))
    monkeypatch.setattr(tasks_mod, "_BG_COLD_TAIL", 4096)
    _install_hosted(monkeypatch, parked.dir)
    registry("sess-a")
    jobs = _by_key(client)["sess-a"]["background_jobs"]
    assert jobs["jobs"] == [
        {"id": "b1", "title": "npm run dev", "agent": False}]
    offset, held = tasks_mod._bg_memo[str(run)]
    assert offset == (run / "out.jsonl").stat().st_size
    assert held == (("b1", "npm run dev", False),)


def test_a_cold_read_stops_at_its_tail(
        client, projects_dir, parked, monkeypatch, registry):
    """The bound's accepted cost, pinned so it is a decision: a list older than
    the tail is not seen on a cold read (a full parse would have found
    `old_job`). Only reachable when one job streams more than the tail since
    the CLI last changed its list."""
    _replied(projects_dir)
    run = _stage_hosted(parked.dir, "r-1", "sess-a", ["old_job"], os.getpid())
    for i in range(200):
        _append(run, {"type": "system", "subtype": "task_progress",
                      "description": f"line {i} " + "x" * 80})
    monkeypatch.setattr(tasks_mod, "_BG_COLD_TAIL", 4096)
    _install_hosted(monkeypatch, parked.dir)
    registry("sess-a")
    assert _by_key(client)["sess-a"]["background_jobs"] is None


def test_a_parked_card_still_outranks_background_work(
        client, projects_dir, parked, monkeypatch, registry):
    _replied(projects_dir)
    _stage_hosted(parked.dir, "r-1", "sess-a", ["bash_1"], os.getpid())
    _install_hosted(monkeypatch, parked.dir,
                    {"r-1": [{"id": "p1", "tool": "Bash", "decision": "",
                              "input": {"command": "rm -rf build"}}]},
                    alive={"r-1"})
    registry("sess-a")
    task = _by_key(client)["sess-a"]
    assert task["status"] == "needs_attention"
    assert task["attention"] == {"tool": "Bash", "summary": "rm -rf build"}
    assert task["background_jobs"] is not None


def test_the_watcher_rings_on_a_background_list_change_only(
        client, projects_dir, parked, monkeypatch, registry):
    """The CLI can empty its background list and stay idle — no registry
    rewrite, no transcript growth — so the watcher reads the new bytes of the
    runs the listing found holding work. A background Agent streams rows into
    the same file every second, and those must not ring."""
    _replied(projects_dir)
    run = _stage_hosted(parked.dir, "r-1", "sess-a", ["bash_1"], os.getpid())
    _install_hosted(monkeypatch, parked.dir)
    registry("sess-a")
    assert _by_key(client)["sess-a"]["background_jobs"] is not None
    assert str(run) in tasks_watch._bg_runs
    assert "sess-a" not in tasks_watch.tick()

    _append(run, {"type": "system", "subtype": "task_progress",
                  "description": "x" * 200})
    assert "sess-a" not in tasks_watch.tick()

    _append(run, _bg_row([]))
    gen = tasks_watch.generation()
    assert "sess-a" in tasks_watch.tick()
    assert tasks_watch.generation() > gen
    # Rung once, not every tick.
    assert "sess-a" not in tasks_watch.tick()

    # The rebuild it triggers sees nothing pending and stops watching.
    assert _by_key(client)["sess-a"]["background_jobs"] is None
    assert tasks_watch._bg_runs == {}

def test_a_broken_run_says_blocked_and_why(client, projects_dir):
    """The other half of the Blocked lane. The word alone cannot tell a reader
    which button to reach for — Retry for a run that broke, Open for one that is
    asking — so the row says which."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _seed_schedule([_entry("e1", "x", T12, state=schedule.SENT, fired=T12,
                           turn="failed", claude_session_id="sess-a")])

    task = _by_key(client)["sess-a"]
    assert task["status"] == "blocked"
    assert task["blocked_reason"] == "failed"
    assert task["attention"] is None


def test_the_listing_puts_what_wants_hands_on_top():
    """Recency is the right order for a page you READ and the wrong one for a
    page you WORK: a run parked at 6am is the most urgent row on the machine and,
    sorted by activity, sinks below every chat typed since."""
    rows = [
        {"key": "fresh", "status": "in_progress", "last_active": 500.0},
        {"key": "broke", "status": "blocked", "last_active": 100.0},
        {"key": "asking", "status": "needs_attention", "last_active": 10.0},
        {"key": "old", "status": "done", "last_active": 400.0},
    ]
    rows.sort(key=tasks_mod._row_order)
    assert [r["key"] for r in rows] == ["asking", "broke", "fresh", "old"]
    # ...and inside a rank it is still recency, which is the page's one honest
    # question once urgency has had its say.
    same = [
        {"key": "older", "status": "needs_attention", "last_active": 1.0},
        {"key": "newer", "status": "needs_attention", "last_active": 2.0},
    ]
    same.sort(key=tasks_mod._row_order)
    assert [r["key"] for r in same] == ["newer", "older"]


def test_deleting_a_waiting_task_stops_its_run_first(
        client, projects_dir, parked):
    """A run parked on a card is deletable (Akshil, 2026-10-19): the door
    stops the run itself — the card denied, the tree ended, the Stop button's
    own action — and then takes the row. "Stop the run first" is no longer an
    answer the reader has to go and act on."""
    _running(projects_dir)
    _stage_run(parked.dir, "r-1", "sess-a")
    agent = parked({"r-1": [{"id": "p1", "tool": "Bash", "decision": "",
                             "input": {}}]}, alive={"r-1"})
    assert _by_key(client)["sess-a"]["status"] == "needs_attention"

    r = client.post("/api/tasks/delete", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert r.status_code == 200, r.text
    # The whole tree, not an interrupt: an interrupt the CLI answers leaves the
    # host alive for a next send that is never coming.
    assert agent.cancel_calls == [("r-1", False)]
    assert "sess-a" not in _by_key(client)


def test_erasing_a_quiet_hand_typed_chat_parked_on_a_card_stops_it_first(
        client, projects_dir, parked, monkeypatch):
    """Bugbot, PR #1752. No entry, no busy registry row, transcript gone quiet:
    a row built WITHOUT the parked index reads this chat `done`, so neither
    running word refused it and no stop reached it — erase would have removed
    the transcript under a live parked process. The door's row now carries
    the index, and the stop lands."""
    path = _write_transcript(projects_dir, "sess-a", "/p", [
        _user("go", _near_now(-10), uuid="u1"),
    ])
    _stage_run(parked.dir, "r-1", "sess-a")
    agent = parked({"r-1": [{"id": "p1", "tool": "Bash", "decision": "",
                             "input": {"command": "rm -rf build"}}]},
                   alive={"r-1"})
    assert _by_key(client)["sess-a"]["status"] == "needs_attention"

    r = client.post("/api/tasks/erase", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert r.status_code == 200, r.text
    assert agent.cancel_calls == [("r-1", False)]
    assert not path.exists()
    assert "sess-a" not in _by_key(client)

    # …and the same quiet chat, stubborn, is refused by ERASE rather than
    # filed `done` and unlinked: the parked word is what the door reads now,
    # and the file stays under the process that would not go (CodeRabbit:
    # delete never touches the transcript, so only erase can prove this).
    monkeypatch.setattr(tasks_mod, "_STOP_PARKED_WAIT_S", 0.2)
    path = _write_transcript(projects_dir, "sess-b", "/p", [
        _user("go", _near_now(-10), uuid="u1"),
    ])
    _stage_run(parked.dir, "r-2", "sess-b")
    agent._runs["r-2"] = [{"id": "p2", "tool": "Bash", "decision": "",
                           "input": {"command": "rm -rf build"}}]
    agent._alive_set.add("r-2")
    agent.stubborn.add("r-2")
    r = client.post("/api/tasks/erase", headers={"X-Fused": "1"}, json={"key": "sess-b"})
    assert r.status_code == 409, r.text
    assert path.exists()
    assert "sess-b" in _by_key(client)


def test_archiving_a_waiting_task_stops_its_run_and_files_it(
        client, projects_dir, parked):
    """Akshil, 2026-10-19. Filing does not stop a run, and a parked run never
    stops on its own — so archive stops it (card denied, tree ended) and then
    files, and the row reads `archived` rather than `needs_attention` for ever."""
    _running(projects_dir)
    _stage_run(parked.dir, "r-1", "sess-a")
    agent = parked({"r-1": [{"id": "p1", "tool": "Bash", "decision": "",
                             "input": {}}]}, alive={"r-1"})
    assert _by_key(client)["sess-a"]["status"] == "needs_attention"

    r = client.post("/api/tasks/archive", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert r.status_code == 200, r.text
    assert r.json()["filed"] is True
    assert r.json()["stopped"] is True
    assert agent.cancel_calls == [("r-1", False)]
    # The transcript is untouched — archive is the reversible verb.
    assert "sess-a" in _by_key(client)


def test_archiving_a_stubborn_waiting_task_files_it_and_says_so(
        client, projects_dir, parked, monkeypatch):
    """Best-effort: the filing is kept, the row stays where the live process
    puts it, and the answer says the run did not stop."""
    monkeypatch.setattr(tasks_mod, "_STOP_PARKED_WAIT_S", 0.2)
    _running(projects_dir)
    _stage_run(parked.dir, "r-1", "sess-a")
    agent = parked({"r-1": [{"id": "p1", "tool": "Bash", "decision": "",
                             "input": {}}]}, alive={"r-1"})
    agent.stubborn.add("r-1")

    r = client.post("/api/tasks/archive", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert r.status_code == 200, r.text
    assert r.json()["filed"] is True
    assert r.json()["stopped"] is False
    # The card was denied on the way (that is `_cancel`'s first act) and the
    # process is still there, so the row reads as a turn in flight — NOT
    # `archived`: the live process outranks the filing until it ends.
    assert "r-1" in agent._alive_set
    assert _by_key(client)["sess-a"]["status"] == "in_progress"


def test_a_card_answered_between_scan_and_kill_is_not_killed(
        client, projects_dir, parked):
    """The race the docstring names: the scan proved the run parked, the user
    answered the card a moment later, and the turn is streaming again. The
    card is read again before the kill, nothing is sent, and the delete is
    refused as a streaming run always is."""
    _running(projects_dir)
    _stage_run(parked.dir, "r-1", "sess-a")
    perms = [{"id": "p1", "tool": "Bash", "decision": "", "input": {}}]
    agent = parked({"r-1": perms}, alive={"r-1"})
    real_scan = tasks_mod._parked_runs

    def scan_then_answer():
        out = real_scan()
        perms[0]["decision"] = "allow"
        return out
    client.app  # noqa: B018 — the client is built; patch after
    tasks_mod._parked_runs = scan_then_answer
    try:
        r = client.post("/api/tasks/delete", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    finally:
        tasks_mod._parked_runs = real_scan
    assert r.status_code == 409, r.text
    assert agent.cancel_calls == []
    assert "sess-a" in _by_key(client)


def test_a_waiting_task_whose_run_will_not_die_is_still_refused(
        client, projects_dir, parked, monkeypatch):
    """The kill is waited on, and a process that outlives it keeps the 409:
    a tombstone over a live run is the exact thing the guard exists for, and
    "proven gone" is the only word that lifts it."""
    monkeypatch.setattr(tasks_mod, "_STOP_PARKED_WAIT_S", 0.2)
    _running(projects_dir)
    _stage_run(parked.dir, "r-1", "sess-a")
    agent = parked({"r-1": [{"id": "p1", "tool": "Bash", "decision": "",
                             "input": {}}]}, alive={"r-1"})
    agent.stubborn.add("r-1")

    r = client.post("/api/tasks/delete", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert r.status_code == 409, r.text
    assert agent.cancelled == ["r-1"]
    assert "sess-a" in _by_key(client)


def test_erasing_a_waiting_task_stops_its_run_before_the_files_go(
        client, projects_dir, parked):
    """Erase takes the same road: the parked run is stopped, THEN the transcript
    leaves the disk — never a file removed under a process still holding it."""
    _running(projects_dir)
    path = projects_dir / "-encoded-sess-a" / "sess-a.jsonl"
    assert path.exists()
    _stage_run(parked.dir, "r-1", "sess-a")
    agent = parked({"r-1": [{"id": "p1", "tool": "Bash", "decision": "",
                             "input": {}}]}, alive={"r-1"})

    r = client.post("/api/tasks/erase", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert r.status_code == 200, r.text
    assert agent.cancelled == ["r-1"]
    assert not path.exists()
    assert "sess-a" not in _by_key(client)


def test_a_streaming_task_is_still_refused_when_nothing_is_parked(
        client, projects_dir, parked):
    """The lifted guard is for the PARKED run only: a turn in flight with no
    card up is still "stop the run first" — nothing was stopped on the way."""
    _running(projects_dir)
    _stage_run(parked.dir, "r-1", "sess-a")
    agent = parked({"r-1": [{"id": "p1", "tool": "Bash",
                             "decision": "allow", "input": {}}]}, alive={"r-1"})
    assert _by_key(client)["sess-a"]["status"] == "in_progress"

    r = client.post("/api/tasks/delete", headers={"X-Fused": "1"}, json={"key": "sess-a"})
    assert r.status_code == 409, r.text
    assert agent.cancelled == []


# ---- a number is never minted from a GUESSED project ---------------------------
# `_place` falls back to decoding the transcript's directory name when the file
# has not recorded its cwd yet — and the decode is lossy: every hyphen becomes a
# separator, so `-private-tmp-pqueue-qa-alpha` reads as `/private/tmp/pqueue/qa/alpha`.
# A number allocated against THAT project lives in a counter of its own, and the
# folder's real counter hands the same number out again a second later: two
# TASK-002s in one folder (browser QA, 2026-09-16, after #1163 started listing a
# row the instant a send is made, before the CLI's first row lands).


def test_a_transcript_with_no_cwd_yet_gets_no_number_until_it_has_one(
        client, projects_dir):
    encoded = "-private-tmp-pqueue-qa-alpha"
    real = "/private/tmp/pqueue-qa/alpha"
    # A sibling in the same folder that has said where it is.
    _write_transcript(projects_dir, "sess-old", real, [_user("earlier", T9)],
                      encoded=encoded)
    # …and a brand-new one whose only row so far carries no cwd at all.
    _write_transcript(projects_dir, "sess-new", None, [
        {"type": "summary", "summary": "Untitled", "timestamp": T10},
    ], encoded=encoded)
    rows = {t["key"]: t for t in _tasks(client)}
    assert rows["sess-old"]["task_id"] == "TASK-001"
    # The guessed project is still what the row is filed under for display…
    assert rows["sess-new"]["project"].startswith("/private/tmp/pqueue")
    # …but it is a GUESS, and a guess mints nothing.
    assert rows["sess-new"]["task_id"] == ""

    # The first real row lands, with the cwd, and the number follows from the
    # folder's own counter — the next free one, not a second TASK-001.
    _write_transcript(projects_dir, "sess-new", real, [
        {"type": "summary", "summary": "Untitled", "timestamp": T10},
        _user("hello", T11),
    ], encoded=encoded)
    rows = {t["key"]: t for t in _tasks(client)}
    assert rows["sess-new"]["project"] == real
    assert rows["sess-new"]["task_id"] == "TASK-002"
    assert rows["sess-old"]["task_id"] == "TASK-001"


def test_a_guessed_project_still_shows_the_number_it_already_has(
        client, projects_dir):
    # Bugbot, PR #1124: leaving a guessed row out of the allocation must not
    # also leave it out of the ANSWER. A session numbered before the rule — or
    # one whose transcript never records a cwd — keeps wearing its number.
    encoded = "-private-tmp-pqueue-qa-alpha"
    _write_transcript(projects_dir, "sess-old", None, [
        {"type": "summary", "summary": "Untitled", "timestamp": T9},
    ], encoded=encoded)
    tasks_store.ensure_ids([("sess-old", "/private/tmp/pqueue/qa/alpha", 1.0)])
    rows = {t["key"]: t for t in _tasks(client)}
    assert rows["sess-old"]["task_id"] == "TASK-001"



def test_cancel_on_a_pending_key_whose_entry_already_ran_stops_its_run(
        client, monkeypatch):
    """`POST /api/tasks/create` answers `pending:<entry>` at once and a page
    holds that key until the session row shows up — so a cancel on it after
    the scheduler claimed the entry must stop the run it started, not answer
    not_running because the MESSAGE is no longer cancellable."""
    from fused_render import project_queue

    _seed_schedule([_entry("e1", "go", _later(-30), target="/p/index.html",
                           state=schedule.SENT, fired=_later(-30),
                           run_id="run-1", claude_session_id="sess-a")])
    calls = []

    class _Agent:
        def _live_run(self, file, session_id=""):
            calls.append(("live", file, session_id))
            return {"run_id": "run-1"}

        def _cancel(self, run_id):
            calls.append(("cancel", run_id))
            return {"cancelled": run_id}

    monkeypatch.setattr(project_queue, "agent_module", lambda: _Agent())
    r = client.post(f"/api/tasks/{tasks_store.pending_key('e1')}/cancel",
                    headers={"X-Fused": "1"})
    assert r.status_code == 200, r.text
    assert r.json() == {"cancelled": True}
    assert calls == [("live", "/p/index.html", "sess-a"), ("cancel", "run-1")]


def test_create_answers_the_stored_target_and_its_folder(client, tmp_path,
                                                          monkeypatch):
    """A handle scopes its feed to the folder the server STORED the target
    under (`?under=` wants an absolute directory), never to the raw string the
    page typed — so the create reply names both `target` and `under`."""
    monkeypatch.setattr(schedule, "run_now", lambda entry_id: {"ok": True})
    app_dir = tmp_path / "proj"
    app_dir.mkdir()
    page = app_dir / "index.html"
    page.write_text("<meta name=\"fused-app\">", encoding="utf-8")

    r = client.post("/api/tasks/create", json={"prompt": "go", "target": str(page)},
                    headers={"X-Fused": "1"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["key"] == tasks_store.pending_key(body["entry_id"])
    assert body["target"] == str(page)
    assert body["under"] == str(app_dir)

    r = client.post("/api/tasks/create", json={"prompt": "go", "target": str(app_dir)},
                    headers={"X-Fused": "1"})
    assert r.status_code == 200, r.text
    assert r.json()["under"] == str(app_dir)


# -- a Fused Web canvas target kicks the workbench skills fetch ----------------
#
# Fused Web (sandbox/showcase, a separate codebase) keeps its own local canvas
# clones at `~/Fused/canvas/<name>` and starts tasks against them through
# `fused.tasks.create` -> this very route. The gate in `claude_agent/agent.py`
# already hands such a session the `workbench` plugin, but only if a clone of
# the skills is already on disk — and the only things that ever fetched it were
# fused-render's own canvases page. A Fused Web-only user reaches this route
# with no clone at all, so `api_task_create` has to kick the same best-effort,
# off-thread, never-raising fetch `canvases._kick_workbench_skills` already
# gives the canvases page.

def test_create_inside_fused_web_canvas_kicks_the_workbench_skills_fetch(
        client, tmp_path, monkeypatch):
    from fused_render import canvases as canvases_mod

    home = tmp_path / "realhome"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setattr(schedule, "run_now", lambda entry_id: {"ok": True})
    kicked = []
    monkeypatch.setattr(canvases_mod, "_kick_workbench_skills",
                        lambda: kicked.append(1))

    target = home / "Fused" / "canvas" / "my_canvas"
    target.mkdir(parents=True)
    r = client.post("/api/tasks/create",
                    json={"prompt": "go", "target": str(target)},
                    headers={"X-Fused": "1"})
    assert r.status_code == 200, r.text
    assert kicked == [1]


def test_create_outside_fused_web_canvas_does_not_kick_the_fetch(
        client, tmp_path, monkeypatch):
    from fused_render import canvases as canvases_mod

    home = tmp_path / "realhome"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setattr(schedule, "run_now", lambda entry_id: {"ok": True})
    kicked = []
    monkeypatch.setattr(canvases_mod, "_kick_workbench_skills",
                        lambda: kicked.append(1))

    # Elsewhere under the ordinary workspace — not inside ~/Fused/canvas.
    target = tmp_path / "proj"
    target.mkdir()
    r = client.post("/api/tasks/create",
                    json={"prompt": "go", "target": str(target)},
                    headers={"X-Fused": "1"})
    assert r.status_code == 200, r.text
    assert kicked == []

    # Nor a sibling that merely starts with the same letters.
    evil = home / "Fused" / "canvas-evil" / "x"
    evil.mkdir(parents=True)
    r = client.post("/api/tasks/create",
                    json={"prompt": "go", "target": str(evil)},
                    headers={"X-Fused": "1"})
    assert r.status_code == 200, r.text
    assert kicked == []


def test_a_failing_kick_never_fails_the_create_request(client, tmp_path,
                                                        monkeypatch):
    """`_kick_workbench_skills` itself never raises (it only starts a thread),
    but the call site must not assume that forever: a raise there is a bug
    in plumbing the route owns, not a reason to fail the user's task."""
    from fused_render import canvases as canvases_mod

    home = tmp_path / "realhome"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setattr(schedule, "run_now", lambda entry_id: {"ok": True})

    def boom():
        raise RuntimeError("no thread for you")
    monkeypatch.setattr(canvases_mod, "_kick_workbench_skills", boom)

    target = home / "Fused" / "canvas" / "my_canvas"
    target.mkdir(parents=True)
    r = client.post("/api/tasks/create",
                    json={"prompt": "go", "target": str(target)},
                    headers={"X-Fused": "1"})
    assert r.status_code == 200, r.text


# ------------------------------------------------------- the duties waiter


# ------------------------------------- summary-only titles (task_summary_titles_enabled)


def test_title_mode_absent_when_summary_titles_off(client, projects_dir, tmp_path):
    _write_transcript(projects_dir, "sess-a", str(tmp_path), [
        _user("fix the login bug", T9), _assistant("Fixed it.", T10)])
    assert "title_mode" not in _tasks(client)[0]


def test_title_mode_summary_when_summary_titles_on(client, projects_dir, tmp_path,
                                                   monkeypatch):
    monkeypatch.setattr(prefs_mod, "task_summary_titles_enabled", lambda: True)
    _write_transcript(projects_dir, "sess-a", str(tmp_path), [
        _user("fix the login bug", T9), _assistant("Fixed it.", T10)])
    row = _tasks(client)[0]
    assert row["title_mode"] == "summary"
    assert row["title"]


# ------------------------------------- the haiku title queue (lanes, feed, worker)


@pytest.fixture()
def recap_on(monkeypatch):
    """Summary titles ON and no worker thread: these tests read the queue, and
    a real worker would run haiku."""
    monkeypatch.setattr(prefs_mod, "task_summary_titles_enabled", lambda: True)
    monkeypatch.setattr(tasks_mod, "_recap_worker", lambda: None)


def _recap_jobs():
    lanes = tasks_mod._recap_heap + tasks_mod._recap_backfill
    return [job for _, _, job in sorted(lanes)]


def test_rows_never_carry_a_recap_and_nothing_queues_with_titles_off(
        client, projects_dir, tmp_path):
    _write_transcript(projects_dir, "sess-a", str(tmp_path), [
        _user("fix the login bug", T9), _assistant("Fixed it.", T10)])
    row = _tasks(client)[0]
    assert row["status"] == "done"
    assert "recap" not in row
    assert row["last_reply"] == "Fixed it."
    assert row["last_message"]["text"] == "fix the login bug"
    assert tasks_mod._recap_heap == [] and tasks_mod._recap_backfill == []
    assert tasks_mod._recap_seen == set()


def test_recap_feed_queues_every_eligible_turn_newest_first(recap_on):
    wants = [{"key": f"k{i}", "file": "/f", "session_id": f"s{i}",
              "for_uuid": "u", "reply_at": float(i), "stale_before": 0.0}
             for i in range(25)]
    tasks_mod._recap_feed(wants[:3])  # a narrowed listing feeds too
    assert len(_recap_jobs()) == 3

    tasks_mod._recap_feed(wants)
    jobs = _recap_jobs()
    assert len(jobs) == 25  # no cap
    assert jobs[0]["reply_at"] == 24.0  # newest reply first
    tasks_mod._recap_feed(wants)  # already queued
    assert len(_recap_jobs()) == 25


def test_recap_seen_is_capped(recap_on):
    tasks_mod._recap_seen.update((f"s{i}", "u", 1.0) for i in range(tasks_mod._RECAP_SEEN_MAX + 1))
    tasks_mod._recap_feed([{"key": "k", "file": "/f", "session_id": "new", "for_uuid": "u",
                            "reply_at": 1.0, "stale_before": 0.0}])
    assert len(tasks_mod._recap_seen) == 1


def _job(sid, reply_at):
    return {"key": sid, "file": "/f", "session_id": sid, "for_uuid": "u",
            "reply_at": reply_at, "stale_before": 0.0}


@pytest.fixture()
def lanes(monkeypatch):
    """The two lanes with no worker thread: `_recap_next` is read directly."""
    monkeypatch.setattr(tasks_mod, "_recap_worker", lambda: None)
    tasks_mod._reset_recaps()
    yield
    tasks_mod._reset_recaps()


def test_recap_backfill_waits_for_the_delay_then_honours_the_gap(lanes):
    now = time.time()
    tasks_mod._recap_feed([_job("a", now - 7200), _job("b", now - 8000)])
    t0 = tasks_mod._recap_started
    with tasks_mod._recap_cond:
        # approx: t0 is time.monotonic(), so `ready - now` carries float
        # rounding that depends on the machine's uptime (10.000000000000114).
        job, wait = tasks_mod._recap_next(t0 + 10)
        assert job is None and wait == pytest.approx(tasks_mod._RECAP_BACKFILL_DELAY_S - 10)
        job, _ = tasks_mod._recap_next(t0 + tasks_mod._RECAP_BACKFILL_DELAY_S)
        assert job["session_id"] == "a"  # newest first
        job, wait = tasks_mod._recap_next(t0 + tasks_mod._RECAP_BACKFILL_DELAY_S + 5)
        assert job is None and wait == pytest.approx(tasks_mod._RECAP_BACKFILL_GAP_S - 5)
        job, _ = tasks_mod._recap_next(t0 + tasks_mod._RECAP_BACKFILL_DELAY_S
                                       + tasks_mod._RECAP_BACKFILL_GAP_S)
        assert job["session_id"] == "b"  # both lanes drain
        assert tasks_mod._recap_next(t0 + 1e6) == (None, None)


@pytest.mark.filterwarnings("ignore::pytest.PytestUnhandledThreadExceptionWarning")
def test_recap_settling_turn_is_queued_without_any_listing(monkeypatch, lanes):
    """A turn inside its settle minute gets the page woken when it ends — an
    idle page has no listing to find it. The worker stops via SystemExit."""
    import threading as _t

    woke = _t.Event()

    def notify(keys=None):
        woke.set()
        raise SystemExit

    monkeypatch.undo()  # `lanes` stubbed the worker; this test wants the real one
    monkeypatch.setattr(tasks_watch, "notify", notify)
    tasks_mod._reset_recaps()
    tasks_mod._recap_feed([dict(_job("s", time.time()), due=time.time() + 0.2)])
    assert tasks_mod._recap_heap == [] and tasks_mod._recap_seen == set()
    assert woke.wait(5)


def test_recap_backfill_jobs_are_marked_for_the_busy_recheck(monkeypatch, lanes):
    now = time.time()
    tasks_mod._recap_feed([_job("a", now - 7200)])
    with tasks_mod._recap_cond:
        job, _ = tasks_mod._recap_next(tasks_mod._recap_started + 1e6)
    assert job["backfill"] is True


# ------------------------------------------------------------- renaming a task
# `POST /api/tasks/rename` — the user's own title, stored on the session's
# settings record, wins every title mode; an empty title restores the automatic
# one.

_FUSED = {"X-Fused": "1"}


def _rename(client, key, title, headers=_FUSED):
    return client.post("/api/tasks/rename", headers=headers,
                       json={"key": key, "title": title})


def test_a_renamed_title_beats_every_other_source(client, projects_dir):
    _write_transcript(projects_dir, "sess-a", "/p", [
        _user("pull the news", T9), _ai_title("News puller"),
    ])
    _seed_schedule([_entry("e1", "pull the news", T9, state=schedule.SENT,
                           fired=T9, turn="ok", claude_session_id="sess-a",
                           title="Morning briefing")])
    assert _tasks(client)[0]["title"] == "Morning briefing"
    r = _rename(client, "sess-a", "  My name ")
    assert r.status_code == 200, r.text
    assert r.json() == {"ok": True, "title": "My name"}
    row = _tasks(client)[0]
    assert (row["title"], row["title_source"]) == ("My name", "renamed")


def test_a_renamed_title_beats_the_first_message_and_clearing_restores_it(
        client, projects_dir):
    _write_transcript(projects_dir, "sess-a", "/p", [_user("fix the parser", T9)])
    _rename(client, "sess-a", "Parser work")
    row = _tasks(client)[0]
    assert (row["title"], row["title_source"]) == ("Parser work", "renamed")
    r = _rename(client, "sess-a", "   ")
    assert r.json() == {"ok": True, "title": ""}
    row = _tasks(client)[0]
    assert (row["title"], row["title_source"]) == ("fix the parser", "message")


def test_a_renamed_title_wins_in_summary_mode(client, projects_dir, tmp_path,
                                              monkeypatch):
    monkeypatch.setattr(prefs_mod, "task_summary_titles_enabled", lambda: True)
    _write_transcript(projects_dir, "sess-a", str(tmp_path), [
        _user("fix the login bug", T9), _assistant("Fixed it.", T10)])
    _rename(client, "sess-a", "Login")
    row = _tasks(client)[0]
    assert row["title_mode"] == "summary"
    assert (row["title"], row["title_source"]) == ("Login", "renamed")


def test_a_multi_line_or_long_title_is_cut_to_its_first_line(client, projects_dir):
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hello", T9)])
    r = _rename(client, "sess-a", "first line\nsecond line")
    assert r.json()["title"] == "first line"
    assert len(_rename(client, "sess-a", "x" * 500).json()["title"]) == 200


def test_rename_refuses_bad_requests(client, projects_dir):
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hello", T9)])
    assert _rename(client, "sess-a", 5).status_code == 400
    assert _rename(client, "nope", "x").status_code == 404
    assert _rename(client, "sess-a", "x", headers={}).status_code == 403
    assert _tasks(client)[0]["title_source"] == "message"


def test_a_task_without_a_session_cannot_be_renamed(client, tmp_path):
    _seed_schedule([_entry("e1", "tomorrow", T12, target=str(tmp_path))])
    key = _tasks(client)[0]["key"]
    assert key.startswith("pending:")
    r = _rename(client, key, "x")
    assert r.status_code == 400
    assert r.json() == {"error": "only a started task can be renamed"}


# ---------------------------- auto-archive on a gone folder

def test_a_task_whose_folder_is_gone_is_archived(client, projects_dir, state_dir,
                                                 tmp_path, monkeypatch):
    """The listing files the task the way the Archive button would: the row
    reads archived in the SAME build, its pending run is called off, and a
    task whose folder is still there is untouched. (The suite's conftest turns
    the pass off because its transcripts name `/p`; this is the one test that
    wants it on.)"""
    monkeypatch.setattr(tasks_mod, "ARCHIVE_MISSING_FOLDERS", True)
    gone = tmp_path / "gone"
    gone.mkdir()
    kept = tmp_path / "kept"
    kept.mkdir()
    _write_transcript(projects_dir, "sess-gone", str(gone), [_user("hi", T9)])
    _write_transcript(projects_dir, "sess-kept", str(kept), [_user("hi", T9)])
    _seed_schedule([
        _entry("e-gone", "tomorrow", T12, claude_session_id="sess-gone"),
    ])
    gone.rmdir()
    rows = _by_key(client)
    assert rows["sess-gone"]["status"] == "archived"
    assert rows["sess-gone"]["folder_missing"] is True
    assert rows["sess-kept"]["status"] == "done"
    rec = json.loads((state_dir / "triage.json").read_text())
    assert rec["sess-gone"]["status"] == "archived"
    assert "sess-kept" not in rec
    states = {e["id"]: e["state"] for e in schedule.list_entries()}
    assert states["e-gone"] == schedule.CANCELLED
    # And it stays archived on the next build rather than being re-filed.
    assert _by_key(client)["sess-gone"]["status"] == "archived"


def test_a_pending_only_task_in_a_gone_folder_is_not_cancelled(client, tmp_path,
                                                                monkeypatch):
    """No session, nothing to file: `archive_task` would only cancel the entry
    and the next build would drop the task with no archived row to take it
    back from (CodeRabbit, PR #1863). It keeps its row and its pending run."""
    monkeypatch.setattr(tasks_mod, "ARCHIVE_MISSING_FOLDERS", True)
    gone = tmp_path / "gone"
    gone.mkdir()
    _seed_schedule([_entry("e-only", "later", T12, target=str(gone / "page.html"))])
    gone.rmdir()
    row = _by_key(client)["pending:e-only"]
    assert row["folder_missing"] is True
    assert row["status"] != "archived"
    states = {e["id"]: e["state"] for e in schedule.list_entries()}
    assert states["e-only"] == schedule.PENDING


def test_a_folder_that_is_back_before_the_filing_is_not_filed(client, projects_dir,
                                                               state_dir, tmp_path,
                                                               monkeypatch):
    """One build asks the disk about a folder once (D1610), and that answer
    is taken when the task is placed. The filing cancels pending runs, so it
    asks again: a folder that reappeared while the build ran is not missing."""
    monkeypatch.setattr(tasks_mod, "ARCHIVE_MISSING_FOLDERS", True)
    gone = tmp_path / "gone"
    gone.mkdir()
    _write_transcript(projects_dir, "sess-gone", str(gone), [_user("hi", T9)])
    # Pointed at the folder itself, so placing the task is what asks the disk
    # about it (`_place`: "is the entry's target still there").
    _seed_schedule([
        _entry("e-gone", "tomorrow", T12, claude_session_id="sess-gone",
               target=str(gone)),
    ])
    gone.rmdir()
    real_numbers = tasks_mod._numbers

    def numbers_after_the_folder_returns(tasks):
        # After every task was placed (the pass has its answer: gone), before
        # any row is built or filed.
        gone.mkdir(exist_ok=True)
        return real_numbers(tasks)
    monkeypatch.setattr(tasks_mod, "_numbers", numbers_after_the_folder_returns)

    row = _by_key(client)["sess-gone"]

    assert row["folder_missing"] is False
    assert row["status"] != "archived"
    triage = state_dir / "triage.json"
    assert "sess-gone" not in (json.loads(triage.read_text()) if triage.exists() else {})
    states = {e["id"]: e["state"] for e in schedule.list_entries()}
    assert states["e-gone"] == schedule.PENDING


# -- replying to an archived task un-archives it (Workspace scope, exception 2) --
# The revival rule above waits for a message that RAN after the filing. A reply
# is the reader saying "I am back", so the sender's own announcement files the
# task back the moment the turn starts, and the page's follow-up route does too.


def test_a_turn_announced_on_an_archived_session_unarchives_it(
        client, projects_dir, state_dir):
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    # Stamped far ahead: no message could have run after it, so the revival
    # rule alone would leave the task in Archive.
    _filed_now(state_dir, at=time.time() + 3600)
    assert _by_key(client)["sess-a"]["status"] == "archived"

    r = client.post("/api/tasks/running", headers={"X-Fused": "1"},
                    json={"session_id": "sess-a", "text": "one more thing"})
    assert r.status_code == 200
    rec = json.loads((state_dir / "triage.json").read_text()).get("sess-a", {})
    assert "status" not in rec, "the filing is dropped by the reply itself"
    assert _by_key(client)["sess-a"]["status"] != "archived"


def test_a_turn_announced_on_a_live_session_touches_no_triage(
        client, projects_dir, state_dir):
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    (state_dir / "triage.json").write_text(
        json.dumps({"sess-a": {"note": "keep me"}}))
    client.post("/api/tasks/running", headers={"X-Fused": "1"},
                json={"session_id": "sess-a"})
    rec = json.loads((state_dir / "triage.json").read_text())["sess-a"]
    assert rec == {"note": "keep me"}


def test_a_page_follow_up_unarchives_the_task(client, projects_dir, state_dir,
                                              monkeypatch, tmp_path):
    _write_transcript(projects_dir, "sess-a", str(tmp_path), [_user("hi", T9)])
    _seed_schedule([_entry("e1", "x", T9, state=schedule.SENT, fired=T9,
                           turn="ok", claude_session_id="sess-a",
                           target=str(tmp_path))])
    _filed_now(state_dir, at=time.time() + 3600)
    assert _by_key(client)["sess-a"]["status"] == "archived"
    monkeypatch.setattr(tasks_mod, "_deliver_page_send",
                        lambda *a, **k: {"queued": False, "key": "sess-a"})
    monkeypatch.setattr(tasks_mod.claude_remote, "admit",
                        lambda ids, fn, *a, **k: fn(*a, **k))
    r = client.post("/api/tasks/sess-a/send", headers={"X-Fused": "1"},
                    json={"text": "ping"})
    assert r.status_code == 200, r.text
    rec = json.loads((state_dir / "triage.json").read_text()).get("sess-a", {})
    assert "status" not in rec


def test_a_turn_announced_on_a_pinned_session_keeps_the_pin_and_rings_nothing(
        client, projects_dir, state_dir, monkeypatch):
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    (state_dir / "triage.json").write_text(json.dumps(
        {"sess-a": {"status": "in_progress", "at": "1"}}))
    rung = []
    monkeypatch.setattr(tasks_mod.tasks_watch, "notify",
                        lambda keys: rung.append(set(keys)))
    r = client.post("/api/tasks/running", headers={"X-Fused": "1"},
                    json={"session_id": "sess-a"})
    assert r.status_code == 200
    rec = json.loads((state_dir / "triage.json").read_text())["sess-a"]
    assert rec["status"] == "in_progress"
    assert tasks_mod._unarchive_for_reply("sess-a", "sess-a") is False
    assert rung == [], "nothing changed, so nothing rings"


def test_a_held_page_follow_up_leaves_the_task_archived(
        client, projects_dir, state_dir, monkeypatch, tmp_path):
    _write_transcript(projects_dir, "sess-a", str(tmp_path), [_user("hi", T9)])
    _seed_schedule([_entry("e1", "x", T9, state=schedule.SENT, fired=T9,
                           turn="ok", claude_session_id="sess-a",
                           target=str(tmp_path))])
    _filed_now(state_dir, at=time.time() + 3600)
    monkeypatch.setattr(tasks_mod.claude_remote, "admit",
                        lambda ids, fn, *a, **k: {"error": tasks_mod.claude_remote.HELD})
    r = client.post("/api/tasks/sess-a/send", headers={"X-Fused": "1"},
                    json={"text": "ping"})
    assert r.status_code == 409
    rec = json.loads((state_dir / "triage.json").read_text()).get("sess-a", {})
    assert rec.get("status") == "archived"


# -- worktrees are recorded off the transcript (Workspace scope, unit 3) --------
# Teardown removes only worktrees the task made, and learns which from the
# EnterWorktree tool's result and from `git worktree add .claude/worktrees/...`.

WT_ROOT = "/repo/.claude/worktrees"


def _enter_worktree_result(path, ts):
    return {"type": "user", "timestamp": ts,
            "toolUseResult": {"worktreePath": path,
                              "worktreeBranch": "worktree-x",
                              "message": f"Created worktree at {path} on branch worktree-x."},
            "message": {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": "t1",
                 "content": f"Created worktree at {path} on branch worktree-x."}]}}


def _bash_use(command, ts, cwd="/repo"):
    return {"type": "assistant", "timestamp": ts, "cwd": cwd,
            "message": {"role": "assistant", "content": [
                {"type": "tool_use", "id": "t2", "name": "Bash",
                 "input": {"command": command}}]}}


def _recorded(projects_dir, records):
    path = _write_transcript(projects_dir, "sess-w", "/repo", records)
    tasks_mod.reset_cache()
    return tasks_mod._scan(str(path))["worktrees"]


def test_an_enter_worktree_result_is_recorded(projects_dir):
    got = _recorded(projects_dir, [_user("hi", T9),
                                   _enter_worktree_result(f"{WT_ROOT}/feat", T10)])
    assert got == [f"{WT_ROOT}/feat"]


def test_git_worktree_add_into_the_managed_dir_is_recorded(projects_dir):
    got = _recorded(projects_dir, [
        _user("hi", T9),
        _bash_use(f"git worktree add -b feat {WT_ROOT}/a origin/main", T10),
        _bash_use("git -C /repo worktree add .claude/worktrees/b -b other", T10),
    ])
    assert got == [f"{WT_ROOT}/a", f"{WT_ROOT}/b"]


def test_a_worktree_outside_the_managed_dir_is_not_recorded(projects_dir):
    got = _recorded(projects_dir, [
        _user("hi", T9),
        _bash_use("git worktree add /tmp/elsewhere -b x", T10),
        _enter_worktree_result("/repo/not-managed/x", T10),
    ])
    assert got == []


def test_a_worktree_is_recorded_once_however_often_it_is_named(projects_dir):
    got = _recorded(projects_dir, [
        _user("hi", T9),
        _enter_worktree_result(f"{WT_ROOT}/feat", T10),
        _enter_worktree_result(f"{WT_ROOT}/feat", T10),
    ])
    assert got == [f"{WT_ROOT}/feat"]


def test_a_non_dict_content_block_is_skipped_not_raised(projects_dir):
    odd = {"type": "assistant", "timestamp": T10, "cwd": "/repo",
           "message": {"role": "assistant", "content": [
               "git worktree add .claude/worktrees/x", None,
               {"type": "tool_use", "id": "t2", "name": "Bash",
                "input": {"command": "git worktree add .claude/worktrees/ok"}}]}}
    got = _recorded(projects_dir, [_user("hi", T9), odd])
    assert got == [f"{WT_ROOT}/ok"]


def test_a_windows_style_path_is_recorded_with_forward_slashes():
    rec = {}
    tasks_mod._add_worktree(rec, "C:\\repo\\.claude\\worktrees\\feat")
    assert rec["worktrees"] == ["C:/repo/.claude/worktrees/feat"]
    other = {}
    tasks_mod._add_worktree(other, "C:\\repo\\elsewhere\\feat")
    assert other == {}


def test_worktree_add_honours_dash_C_and_a_leading_cd(projects_dir):
    got = _recorded(projects_dir, [
        _user("hi", T9),
        _bash_use("git -C /other worktree add .claude/worktrees/c", T10),
        _bash_use("cd /elsewhere && git worktree add .claude/worktrees/d", T10),
        _bash_use("cd sub; git worktree add .claude/worktrees/e", T10),
    ])
    assert got == ["/other/.claude/worktrees/c", "/elsewhere/.claude/worktrees/d",
                   "/repo/sub/.claude/worktrees/e"]


def test_an_ambiguous_relative_worktree_command_is_not_recorded(projects_dir):
    got = _recorded(projects_dir, [
        _user("hi", T9),
        _bash_use("git worktree add $WT/.claude/worktrees/v", T10),
        _bash_use("git -C $DIR worktree add .claude/worktrees/w", T10),
        _bash_use("make && cd sub && git worktree add .claude/worktrees/x", T10),
    ])
    assert got == []


# -- archive tears the task down (Workspace scope, unit 3)-----------------------


def _git_worktree(tmp_path, name):
    """A real repo with one managed worktree; returns (worktree path)."""
    import subprocess
    root = tmp_path / "wtrepo"
    git = ["git", "-c", "user.email=t@t", "-c", "user.name=t",
           "-c", "commit.gpgsign=false"]
    if not root.exists():
        root.mkdir()
        subprocess.run([*git, "init", "-b", "main"], cwd=root, check=True,
                       capture_output=True)
        (root / "f").write_text("f")
        subprocess.run([*git, "add", "."], cwd=root, check=True, capture_output=True)
        subprocess.run([*git, "commit", "-m", "x"], cwd=root, check=True,
                       capture_output=True)
    path = root / ".claude" / "worktrees" / name
    subprocess.run([*git, "worktree", "add", "-b", f"wt-{name}", str(path)],
                   cwd=root, check=True, capture_output=True)
    return str(path)


@pytest.fixture()
def no_runs(monkeypatch):
    monkeypatch.setattr(tasks_mod, "_agent_module", lambda: None)


def _post_archive(client, key):
    r = client.post("/api/tasks/archive", headers={"X-Fused": "1"}, json={"key": key})
    assert r.status_code == 200, r.text
    return r.json()


def test_archive_removes_a_clean_recorded_worktree(client, projects_dir, tmp_path,
                                                    no_runs):
    wt = _git_worktree(tmp_path, "clean")
    # No remote exists, so a remote-tracking ref at HEAD is what makes the
    # branch count as pushed.
    import subprocess
    subprocess.run(["git", "update-ref", "refs/remotes/origin/main", "HEAD"],
                   cwd=wt, check=True, capture_output=True)
    _write_transcript(projects_dir, "sess-a", str(tmp_path), [
        _user("hi", T9), _enter_worktree_result(wt, T10)])
    body = _post_archive(client, "sess-a")
    assert body["filed"] is True
    assert body["teardown"]["removed"] == [wt]
    assert body["teardown"]["kept"] == []
    assert not os.path.exists(wt)


def test_archive_keeps_and_reports_a_dirty_worktree(client, projects_dir, tmp_path,
                                                     no_runs):
    wt = _git_worktree(tmp_path, "dirty")
    open(os.path.join(wt, "new.txt"), "w").write("x")
    _write_transcript(projects_dir, "sess-a", str(tmp_path), [
        _user("hi", T9), _enter_worktree_result(wt, T10)])
    body = _post_archive(client, "sess-a")
    assert body["filed"] is True, "a kept worktree never blocks the filing"
    (kept,) = body["teardown"]["kept"]
    assert kept["path"] == wt
    assert "dirty" in kept["reasons"]
    assert kept["dirty_files"] == 1
    assert os.path.isdir(wt)


def test_an_older_task_with_no_recorded_worktree_tears_nothing_down(
        client, projects_dir, tmp_path, no_runs):
    wt = _git_worktree(tmp_path, "unrecorded")
    _write_transcript(projects_dir, "sess-a", str(tmp_path), [_user("hi", T9)])
    body = _post_archive(client, "sess-a")
    assert body["teardown"]["removed"] == [] and body["teardown"]["kept"] == []
    assert os.path.isdir(wt)


def test_remove_anyway_removes_a_kept_worktree(client, projects_dir, tmp_path,
                                               no_runs):
    wt = _git_worktree(tmp_path, "dirty")
    open(os.path.join(wt, "new.txt"), "w").write("x")
    _write_transcript(projects_dir, "sess-a", str(tmp_path), [
        _user("hi", T9), _enter_worktree_result(wt, T10)])
    _post_archive(client, "sess-a")
    assert os.path.isdir(wt)
    r = client.post("/api/tasks/worktrees/remove", headers={"X-Fused": "1"},
                    json={"key": "sess-a", "paths": [wt]})
    assert r.status_code == 200, r.text
    assert r.json()["removed"] == [wt]
    assert not os.path.exists(wt)


def test_remove_anyway_refuses_a_path_the_task_never_recorded(
        client, projects_dir, tmp_path, no_runs):
    other = _git_worktree(tmp_path, "other")
    _write_transcript(projects_dir, "sess-a", str(tmp_path), [_user("hi", T9)])
    r = client.post("/api/tasks/worktrees/remove", headers={"X-Fused": "1"},
                    json={"key": "sess-a", "paths": [other]})
    assert r.status_code == 200
    assert r.json()["removed"] == []
    assert os.path.isdir(other)


def test_archive_stops_the_sessions_live_run(client, projects_dir, tmp_path,
                                              monkeypatch):
    seen = {}

    class Agent:
        RUNS = str(tmp_path / "runs")

    monkeypatch.setattr(tasks_mod, "_agent_module", lambda: Agent)
    monkeypatch.setattr(tasks_mod.project_queue, "scan_runs",
                        lambda agent=None, limit=None: [
                            {"run_id": "r1", "run_dir": "/x/r1", "sessions": ["sess-a"]}])
    from fused_render.server import task_teardown
    monkeypatch.setattr(task_teardown, "stop_session",
                        lambda sid, agent, runs, **k: seen.update(sid=sid, runs=runs)
                        or {"stopped": 1, "killed": []})
    _write_transcript(projects_dir, "sess-a", str(tmp_path), [_user("hi", T9)])
    body = _post_archive(client, "sess-a")
    assert seen["sid"] == "sess-a" and seen["runs"][0]["run_id"] == "r1"
    assert body["teardown"]["stopped"] == 1


def test_removing_a_folder_from_the_desk_files_tasks_without_teardown(
        client, projects_dir, tmp_path, no_runs, monkeypatch):
    from fused_render.server.routers import current_apps
    _write_transcript(projects_dir, "sess-a", str(tmp_path), [_user("hi", T9)])
    task = tasks_mod._collect()["sess-a"]
    monkeypatch.setattr(current_apps, "_folder_tasks", lambda folder: [task])
    called = []
    monkeypatch.setattr(tasks_mod, "_teardown_task",
                        lambda *a, **k: called.append(1) or {})
    out = current_apps._archive_folder(str(tmp_path))
    assert out["archived"] == 1
    assert called == [], "the desk door files; it never stops or removes anything"
    assert "teardown" not in task


def test_a_worktree_another_open_task_records_is_kept_in_use(
        client, projects_dir, tmp_path, no_runs):
    wt = _git_worktree(tmp_path, "shared")
    import subprocess
    subprocess.run(["git", "update-ref", "refs/remotes/origin/main", "HEAD"],
                   cwd=wt, check=True, capture_output=True)
    for sid in ("sess-a", "sess-b"):
        _write_transcript(projects_dir, sid, str(tmp_path), [
            _user("hi", T9), _enter_worktree_result(wt, T10)])
    body = _post_archive(client, "sess-a")
    assert body["teardown"]["removed"] == []
    assert body["teardown"]["kept"][0]["reasons"] == ["in use"]
    assert os.path.isdir(wt)


def test_a_worktree_that_is_a_live_runs_cwd_is_kept_in_use(
        client, projects_dir, tmp_path, monkeypatch):
    wt = _git_worktree(tmp_path, "live")
    import subprocess
    subprocess.run(["git", "update-ref", "refs/remotes/origin/main", "HEAD"],
                   cwd=wt, check=True, capture_output=True)

    class Agent:
        RUNS = str(tmp_path / "runs")

    monkeypatch.setattr(tasks_mod, "_agent_module", lambda: Agent)
    monkeypatch.setattr(tasks_mod.project_queue, "scan_runs",
                        lambda agent=None, limit=None: [
                            {"run_id": "r9", "run_dir": "/x/r9", "sessions": ["zzz"],
                             "meta": {"cwd": wt}}])
    monkeypatch.setattr(tasks_mod.project_queue, "run_alive", lambda a, d: True)
    _write_transcript(projects_dir, "sess-a", str(tmp_path), [
        _user("hi", T9), _enter_worktree_result(wt, T10)])
    body = _post_archive(client, "sess-a")
    assert body["teardown"]["kept"][0]["reasons"] == ["in use"]
    assert os.path.isdir(wt)


def test_holds_endpoint_reports_a_tasks_recorded_worktrees(client, projects_dir,
                                                           tmp_path):
    from fused_render.server import task_teardown
    task_teardown.reset_holds_cache()
    wt = _git_worktree(tmp_path, "holds")
    import subprocess
    subprocess.run(["git", "update-ref", "refs/remotes/origin/main", "HEAD"],
                   cwd=wt, check=True, capture_output=True)
    open(os.path.join(wt, "new.txt"), "w").write("x")
    _write_transcript(projects_dir, "sess-a", str(tmp_path), [
        _user("hi", T9), _enter_worktree_result(wt, T10)])
    _write_transcript(projects_dir, "sess-b", str(tmp_path), [_user("yo", T9)])
    r = client.post("/api/tasks/holds", headers={"X-Fused": "1"},
                    json={"ids": ["sess-a", "sess-b", "nope"]})
    assert r.status_code == 200, r.text
    held = r.json()["holds"]
    assert list(held) == ["sess-a"], "tasks with no recorded worktree are absent"
    (row,) = held["sess-a"]
    assert row["path"] == wt and row["reasons"] == ["dirty"]
    assert row["dirty_files"] == 1
    assert row["branch"] == "wt-holds"


def test_consecutive_holds_chunks_share_one_collect(client, projects_dir, tmp_path,
                                                    monkeypatch):
    _write_transcript(projects_dir, "sess-a", str(tmp_path), [_user("hi", T9)])
    tasks_mod.reset_cache()
    calls = []
    real = tasks_mod._collect
    monkeypatch.setattr(tasks_mod, "_collect",
                        lambda *a, **k: calls.append(1) or real(*a, **k))
    for _ in range(2):
        r = client.post("/api/tasks/holds", headers={"X-Fused": "1"},
                        json={"ids": ["sess-a"]})
        assert r.status_code == 200
    assert len(calls) == 1


def test_holds_are_not_on_the_list_payload(client, projects_dir, tmp_path):
    wt = _git_worktree(tmp_path, "lp")
    _write_transcript(projects_dir, "sess-a", str(tmp_path), [
        _user("hi", T9), _enter_worktree_result(wt, T10)])
    row = _by_key(client)["sess-a"]
    assert "worktrees" not in row and "holds" not in row

# ------------------------------------- stable AI titles (task_summary_titles_enabled)


@pytest.fixture()
def titles_on(monkeypatch):
    """Summary flag ON, no worker thread: tests read the queue."""
    monkeypatch.setattr(prefs_mod, "task_summary_titles_enabled", lambda: True)
    monkeypatch.setattr(tasks_mod, "_recap_worker", lambda: None)


def _title_job(task, rec, settings=None, status="done", reply="Fixed it.",
               title="fix the login bug", source="message", out=None):
    out = [] if out is None else out
    tasks_mod._title_candidate(task, rec, status, reply, settings or {}, title,
                               source, out)
    return out


def _title_task(tmp_path):
    return {"key": "k", "session_id": "s", "project": str(tmp_path),
            "first_prompt": "fix the login bug"}


def _title_rec(count=1, age=3600.0):
    return {"tail": [{"anchor": "u1", "at": time.time() - age}], "count": count,
            "reply_at": time.time() - age}


def test_title_candidate_first_title_then_waits_three_prompts(tmp_path):
    task = _title_task(tmp_path)
    jobs = _title_job(task, _title_rec(count=1))
    assert len(jobs) == 1
    job = jobs[0]
    assert job["want_title"] is True and "want_recap" not in job
    assert job["current_title"] == "fix the login bug"
    assert job["first_message"] == "fix the login bug" and job["prompts"] == 1

    def stored(turns, text="Fixing the login bug", failed_at=0.0):
        # `at` after the turn ended, so only the prompt count can want a refresh.
        return {"s": {"ai_title": {"text": text, "at": time.time(), "turns": turns,
                                   "failed_at": failed_at}}}

    # Titled at 1 prompt: not again at 2 or 3, wanted at 4 (+3).
    assert _title_job(task, _title_rec(count=3), stored(1)) == []
    jobs = _title_job(task, _title_rec(count=4), stored(1))
    assert len(jobs) == 1 and jobs[0]["current_title"] == "Fixing the login bug"
    # A repeated title still recorded `turns`, so it waits another three.
    assert _title_job(task, _title_rec(count=5), stored(4)) == []


def test_title_candidate_skips_chosen_names_and_unstarted_turns(tmp_path):
    task = _title_task(tmp_path)
    for source in ("renamed", "user"):
        assert _title_job(task, _title_rec(), source=source) == []
    assert _title_job(task, _title_rec(), source="ai") != []
    for status in ("upcoming", "queued"):
        assert _title_job(task, _title_rec(), status=status) == []
    assert _title_job(task, _title_rec(), reply=tasks_mod._QUEUED_REPLY) == []
    for status in ("blocked", "archived", "in_progress", "needs_attention"):
        assert len(_title_job(task, _title_rec(), status=status)) == 1
    assert _title_job(dict(task, session_id=""), _title_rec()) == []
    assert _title_job(task, {"tail": [], "count": 0}) == []


def test_title_candidate_titles_a_running_session_at_once(tmp_path):
    task = _title_task(tmp_path)
    job, = _title_job(task, _title_rec(age=1.0), status="in_progress", reply="")
    assert job["want_title"] is True and "want_recap" not in job
    assert "due" not in job


def test_title_candidate_retries_a_failure_after_the_cooldown(tmp_path):
    task = _title_task(tmp_path)

    def stored(failed_ago, text=""):
        return {"s": {"ai_title": {"text": text, "at": 1.0, "turns": 1,
                                   "failed_at": time.time() - failed_ago}}}

    assert _title_job(task, _title_rec(count=1), stored(10)) == []
    assert len(_title_job(task, _title_rec(count=1),
                          stored(tasks_mod._RECAP_RETRY_S + 5))) == 1
    # A failed refresh that still has a title holds off through the cooldown too.
    assert _title_job(task, _title_rec(count=9), stored(10, "Old title")) == []


def _run_job(**over):
    job = {"key": "k", "file": "/f", "session_id": "s", "for_uuid": "u",
           "reply_at": 5.0, "stale_before": 0.0, "transcript": "/t.jsonl",
           "want_title": True, "prompts": 4, "turns": 4,
           "current_title": "cur", "first_message": "first"}
    job.update(over)
    return job


def test_recap_run_asks_for_a_title_only_then_wakes_the_page(monkeypatch, titles_on):
    asked, woke = [], []
    monkeypatch.setattr(tasks_mod, "_agent_module", lambda: object())

    def session_title(agent, f, sid, uuid, transcript="", **kw):
        asked.append((f, sid, uuid, transcript, kw))
        return "A fine title"

    monkeypatch.setattr(sessions_mod, "_session_title", session_title)
    monkeypatch.setattr(sessions_mod, "_recap",
                        lambda *a, **k: pytest.fail("no recap call expected"))
    monkeypatch.setattr(tasks_watch, "notify", lambda keys=None: woke.append(keys))
    tasks_mod._recap_run(_run_job())
    (f, sid, uuid, transcript, kw), = asked
    assert (f, sid, uuid, transcript) == ("/f", "s", "u", "/t.jsonl")
    assert isinstance(kw.pop("started_at"), float)
    assert kw == {"current": "cur", "first": "first", "prompts_seen": 4}
    assert woke == [{"k", "s"}]


def _store_title(monkeypatch, **fields):
    stored = {"text": "Stored", "at": 10.0, "turns": 4, "failed_at": 0.0, **fields}
    monkeypatch.setattr(tasks_mod.tasks_store, "settings_state", lambda: {})
    monkeypatch.setattr(tasks_mod.tasks_store, "session_ai_title",
                        lambda state, sid: stored)


def test_recap_run_skips_when_the_same_title_is_already_stored(monkeypatch, titles_on):
    """Another job already produced this exact title: no model call, no write."""
    monkeypatch.setattr(tasks_mod, "_agent_module", lambda: object())
    monkeypatch.setattr(sessions_mod, "_session_title",
                        lambda *a, **k: pytest.fail("title already stored"))
    monkeypatch.setattr(tasks_watch, "notify", lambda keys=None: None)
    _store_title(monkeypatch, at=10.0, turns=4)
    tasks_mod._recap_run(_run_job(reply_at=5.0, turns=4))


def test_recap_run_still_asks_when_turns_or_time_differ(monkeypatch, titles_on):
    asked = []
    monkeypatch.setattr(tasks_mod, "_agent_module", lambda: object())
    monkeypatch.setattr(sessions_mod, "_session_title",
                        lambda *a, **k: asked.append(1) or "T")
    monkeypatch.setattr(tasks_watch, "notify", lambda keys=None: None)
    _store_title(monkeypatch, at=10.0, turns=1)  # a 3-prompt refresh
    tasks_mod._recap_run(_run_job(reply_at=5.0, turns=4))
    _store_title(monkeypatch, at=1.0, turns=4)   # stored before the reply
    tasks_mod._recap_run(_run_job(reply_at=5.0, turns=4))
    _store_title(monkeypatch, at=10.0, turns=4, failed_at=11.0)
    tasks_mod._recap_run(_run_job(reply_at=5.0, turns=4))
    assert len(asked) == 3


def test_title_candidate_jobs_carry_the_prompt_count_as_turns(tmp_path):
    job, = _title_job(_title_task(tmp_path), _title_rec(count=3))
    assert job["turns"] == 3


def _two_time_rec(count, said_ago=300.0, reply_ago=120.0):
    now = time.time()
    return {"tail": [{"anchor": "u1", "at": now - said_ago}], "count": count,
            "reply_at": now - reply_ago}


def test_title_candidate_first_turn_settles_a_title_written_between_prompt_and_reply(tmp_path):
    """First turn (stored turns <= 1): the first title came from the first
    message only, so it settles once after the reply; not once it is newer."""
    task = _title_task(tmp_path)
    now = time.time()
    rec = _two_time_rec(1)
    job, = _title_job(task, rec, _settle_stored(at=now - 200.0, turns=1))
    assert "due" not in job
    assert _title_job(task, rec, _settle_stored(at=now - 60.0, turns=1)) == []


def test_title_candidate_no_settle_for_a_title_written_mid_turn(tmp_path):
    """The 3-prompt refresh ran when the 4th prompt was sent and stamped `at`
    mid-turn: the turn already has its title, so no settle refresh follows."""
    task = _title_task(tmp_path)
    rec = _two_time_rec(4)
    assert _title_job(task, rec, _settle_stored(at=time.time() - 200.0, turns=4)) == []


def test_title_candidate_settles_a_title_that_predates_the_turn(tmp_path):
    task = _title_task(tmp_path)
    now = time.time()
    rec = _two_time_rec(5)
    stored = _settle_stored(at=now - 1000.0, turns=4)
    job, = _title_job(task, rec, stored)
    assert "due" not in job
    rec = _two_time_rec(5, said_ago=100.0, reply_ago=30.0)
    job, = _title_job(task, rec, stored)
    assert job["due"] == rec["reply_at"] + tasks_mod._RECAP_SETTLE_S


def test_recap_run_with_the_summary_flag_off_never_asks(monkeypatch):
    """Flag off: never asked, and un-marked so a later listing can queue it."""
    monkeypatch.setattr(tasks_mod, "_agent_module", lambda: object())
    monkeypatch.setattr(sessions_mod, "_session_title",
                        lambda *a, **k: pytest.fail("title flag is off"))
    monkeypatch.setattr(sessions_mod, "_recap",
                        lambda *a, **k: pytest.fail("no recap call expected"))
    monkeypatch.setattr(prefs_mod, "task_summary_titles_enabled", lambda: False)
    job = _run_job()
    tasks_mod._recap_seen.add(tasks_mod._job_seen(job))
    tasks_mod._recap_run(job)
    assert tasks_mod._job_seen(job) not in tasks_mod._recap_seen


def test_recap_run_unmarks_a_failed_title_job(monkeypatch, titles_on):
    job = _run_job()
    monkeypatch.setattr(tasks_mod, "_agent_module", lambda: object())
    monkeypatch.setattr(tasks_watch, "notify", lambda keys=None: None)
    for title, kept in (("", False), ("Real title", True)):
        tasks_mod._recap_seen.add(tasks_mod._job_seen(job))
        monkeypatch.setattr(sessions_mod, "_session_title",
                            lambda *a, _t=title, **k: _t)
        tasks_mod._recap_run(job)
        assert (tasks_mod._job_seen(job) in tasks_mod._recap_seen) is kept


def test_listing_titles_rows_by_the_stored_ai_title_only_with_the_flag(
        client, projects_dir, tmp_path, monkeypatch):
    monkeypatch.setattr(tasks_mod, "_recap_worker", lambda: None)
    _write_transcript(projects_dir, "sess-a", str(tmp_path), [
        _user("fix the login bug", T9), _assistant("Fixed it.", T10)])
    tasks_store.record_ai_title("sess-a", "Login redirect bug fix", 1)
    # Flag off: byte-for-byte the old row, the stored title is ignored.
    row = _tasks(client)[0]
    assert (row["title"], row["title_source"]) == ("fix the login bug", "message")
    assert "title_mode" not in row and "recap" not in row
    assert tasks_mod._recap_heap == [] and tasks_mod._recap_backfill == []

    monkeypatch.setattr(prefs_mod, "task_summary_titles_enabled", lambda: True)
    row = _tasks(client)[0]
    assert (row["title"], row["title_source"]) == ("Login redirect bug fix", "ai")
    assert row["title_mode"] == "summary"
    assert "recap" not in row

    _rename(client, "sess-a", "My own name")
    row = _tasks(client)[0]
    assert (row["title"], row["title_source"]) == ("My own name", "renamed")


def test_listing_queues_a_title_job_with_only_the_summary_flag(
        client, projects_dir, tmp_path, titles_on):
    _write_transcript(projects_dir, "sess-a", str(tmp_path), [
        _user("fix the login bug", T9), _assistant("Fixed it.", T10)])
    row = _tasks(client)[0]
    assert "recap" not in row
    job, = _recap_jobs()
    assert job["want_title"] is True and "want_recap" not in job
    assert job["session_id"] == "sess-a" and job["prompts"] == 1
    _tasks(client)  # polled again: still one job
    assert len(_recap_jobs()) == 1


def _settle_stored(at, text="Fixing the login bug", turns=1, failed_at=0.0):
    return {"s": {"ai_title": {"text": text, "at": at, "turns": turns,
                               "failed_at": failed_at}}}


def test_title_candidate_refreshes_a_title_written_before_the_turn_ended(tmp_path):
    """Settle trigger: an ENDED turn whose stored AI title predates its end is
    re-titled once the settle minute has passed, without waiting three prompts."""
    task = _title_task(tmp_path)
    rec = _title_rec(count=1, age=120.0)
    stored = _settle_stored(at=rec["reply_at"] - 500.0)
    job, = _title_job(task, rec, stored)
    assert job["want_title"] is True and "due" not in job
    assert job["current_title"] == "Fixing the login bug"
    # Every ended status counts; a running one does not.
    for status in ("blocked", "archived"):
        assert len(_title_job(task, rec, stored, status=status)) == 1
    for status in ("in_progress", "needs_attention"):
        assert _title_job(task, rec, stored, status=status) == []


def test_title_candidate_settle_refresh_inside_the_minute_is_held_with_a_due(tmp_path):
    task = _title_task(tmp_path)
    rec = _title_rec(count=1, age=30.0)
    job, = _title_job(task, rec, _settle_stored(at=rec["reply_at"] - 500.0))
    assert job["due"] == rec["reply_at"] + tasks_mod._RECAP_SETTLE_S
    assert job["due"] > time.time()


def test_title_candidate_settle_refresh_once_per_turn(tmp_path):
    """A title stamped at or after the turn's end is current: not re-asked."""
    task = _title_task(tmp_path)
    rec = _title_rec(count=1, age=120.0)
    assert _title_job(task, rec, _settle_stored(at=rec["reply_at"])) == []
    assert _title_job(task, rec, _settle_stored(at=time.time())) == []


def test_title_candidate_settle_refresh_respects_the_failure_cooldown(tmp_path):
    task = _title_task(tmp_path)
    rec = _title_rec(count=1, age=120.0)
    stored = _settle_stored(at=rec["reply_at"] - 500.0, failed_at=time.time() - 10)
    assert _title_job(task, rec, stored) == []


def test_title_candidate_settle_refresh_never_for_chosen_names(tmp_path):
    task = _title_task(tmp_path)
    rec = _title_rec(count=1, age=120.0)
    stored = _settle_stored(at=rec["reply_at"] - 500.0)
    for source in ("renamed", "user"):
        assert _title_job(task, rec, stored, source=source) == []


def test_title_candidate_existing_triggers_skip_the_settle_wait(tmp_path):
    """No stored title, or three more prompts: asked at once, even on a turn
    that ended seconds ago."""
    task = _title_task(tmp_path)
    rec = _title_rec(count=1, age=5.0)
    job, = _title_job(task, rec)
    assert "due" not in job
    rec = _title_rec(count=4, age=5.0)
    job, = _title_job(task, rec, _settle_stored(at=rec["reply_at"] - 500.0, turns=1))
    assert "due" not in job


def test_title_candidate_wants_a_title_after_the_scan_count_resets(tmp_path):
    task = _title_task(tmp_path)
    stored = {"s": {"ai_title": {"text": "Fixing the login bug", "at": time.time(),
                                 "turns": 12, "failed_at": 0.0}}}
    # The scan record restarted (count 1 < stored turns 12): a reset, so wanted.
    jobs = _title_job(task, _title_rec(count=1), stored)
    assert len(jobs) == 1 and jobs[0]["prompts"] == 1
    # Equal count is not a reset: still waits for three more prompts.
    assert _title_job(task, _title_rec(count=12), stored) == []


def test_add_worktree_backslash_path_survives_ntpath_normpath(monkeypatch):
    # On Windows os.path is ntpath, whose normpath turns "/" back into "\";
    # the managed-folder check splits on "/", so the code must use posixpath.
    import ntpath

    monkeypatch.setattr(tasks_mod.os, "path", ntpath)
    rec: dict = {}
    tasks_mod._add_worktree(rec, "C:\\repo\\.claude\\worktrees\\feat")
    assert rec["worktrees"] == ["C:/repo/.claude/worktrees/feat"]


# A breakout (`breakouts.json`) is a Claude session that is never a task; the
# parent chat it was forked from still lists.


def test_a_breakout_session_is_not_listed_but_its_parent_is(
        client, projects_dir):
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _write_transcript(projects_dir, "sess-b", "/p", [_user("side", T9)])
    assert {t["key"] for t in _tasks(client)} == {"sess-a", "sess-b"}
    tasks_store.mark_breakout("sess-b")
    assert [t["key"] for t in _tasks(client)] == ["sess-a"]
    assert [t["key"] for t in _pulse(client)] == ["sess-a"]


# ---------------------------------------------------------------- favouriting
# `POST /api/tasks/favourite` — the rail card's star. Global, keyed by task key,
# at most one favourite open at a time.


def _favourite(client, key, on=True, open=None, headers=_FUSED):
    body = {"key": key, "on": on}
    if open is not None:
        body["open"] = open
    return client.post("/api/tasks/favourite", headers=headers, json=body)


def test_starring_a_task_puts_the_star_on_the_row_and_the_pulse(client,
                                                                projects_dir):
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    assert _by_key(client)["sess-a"]["starred"] is False
    r = _favourite(client, "sess-a")
    assert r.status_code == 200, r.text
    assert r.json() == {"ok": True, "key": "sess-a", "starred": True, "open": True}
    row = _by_key(client)["sess-a"]
    assert (row["starred"], row["starred_open"]) == (True, True)
    pulse = {t["key"]: t for t in _pulse(client)}["sess-a"]
    assert (pulse["starred"], pulse["starred_open"]) == (True, True)
    # When it was starred rides too (the rail sorts newest star first), and
    # survives the card's open/close writes; unstarred it is None.
    assert isinstance(pulse["starred_at"], float) and pulse["starred_at"] == row["starred_at"]
    _favourite(client, "sess-a", on=None, open=False)
    assert {t["key"]: t for t in _pulse(client)}["sess-a"]["starred_at"] == pulse["starred_at"]
    _favourite(client, "sess-a", on=False)
    assert {t["key"]: t for t in _pulse(client)}["sess-a"]["starred_at"] is None


# ------------------------------------------------------------- task icons
# `POST /api/tasks/icon` and the star (owner, 2026-11-16): the icon and the
# star are two things — a pick is worn starred or not, Remove gives the ring
# back starred or not, a star brings a removed icon back, and an unstar keeps
# whatever face the task wore (2026-11-25).


def _icon(client, key, slot):
    return client.post("/api/tasks/icon", headers=_FUSED,
                       json={"key": key, "slot": slot})


def _face(client, key):
    row = _by_key(client)[key]
    pulse = {t["key"]: t for t in _pulse(client)}[key]
    # The pulse (the rail's rings, the Tasks page's first paint) agrees.
    assert (pulse["icon_slot"], pulse["icon_picked"]) == (
        row["icon_slot"], row["icon_picked"])
    return row["icon_slot"], row["icon_picked"]


def test_a_picked_icon_shows_on_an_unstarred_row_and_stays_on_unstar(
        client, projects_dir):
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    assert _face(client, "sess-a") == (None, False)
    r = _icon(client, "sess-a", 42)
    assert r.status_code == 200, r.text
    assert r.json() == {"ok": True, "icon_slot": 42, "icon_picked": True}
    # The cached listing was told: the row repaints with the face.
    assert _face(client, "sess-a") == (42, True)
    _favourite(client, "sess-a")
    assert _face(client, "sess-a") == (42, True)
    _favourite(client, "sess-a", on=False)
    assert _face(client, "sess-a") == (42, True)


def test_remove_gives_a_favourite_the_ring_and_a_new_star_brings_it_back(
        client, projects_dir):
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _favourite(client, "sess-a")
    own, picked = _face(client, "sess-a")
    assert own is not None and picked is False
    r = _icon(client, "sess-a", None)
    assert r.json() == {"ok": True, "icon_slot": None, "icon_picked": False}
    assert _face(client, "sess-a") == (None, False)
    assert _by_key(client)["sess-a"]["starred"] is True
    # A stale window's second star on a task already starred does not undo
    # the Remove: only a task BECOMING starred gets its icon back.
    _favourite(client, "sess-a")
    assert _face(client, "sess-a") == (None, False)
    _favourite(client, "sess-a", on=False)
    assert _face(client, "sess-a") == (None, False)
    _favourite(client, "sess-a")
    assert _face(client, "sess-a") == (own, False)


def test_an_auto_icon_stays_after_unstar(client, projects_dir):
    """Owner, 2026-11-25: "we will not remove icon when we unfav"."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _favourite(client, "sess-a")
    own, picked = _face(client, "sess-a")
    assert own is not None and picked is False
    _favourite(client, "sess-a", on=False)
    assert _face(client, "sess-a") == (own, True)
    # A second unstar from a stale window changes nothing.
    _favourite(client, "sess-a", on=False)
    assert _face(client, "sess-a") == (own, True)


def test_an_icon_for_a_task_with_no_number_is_a_quiet_409(client):
    r = _icon(client, "nobody", 3)
    assert r.status_code == 409
    assert "number" in r.json()["error"]


def test_an_icon_out_of_range_is_a_400(client, projects_dir):
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _by_key(client)
    assert _icon(client, "sess-a", 299).status_code == 400
    assert _icon(client, "sess-a", -1).status_code == 400


def test_opening_a_second_favourite_closes_the_first(client, projects_dir):
    """An explicit `open: true` still swaps the open card."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _write_transcript(projects_dir, "sess-b", "/p", [_user("yo", T10)])
    _favourite(client, "sess-a")
    assert _favourite(client, "sess-b", open=True).json()["open"] is True
    rows = _by_key(client)
    assert (rows["sess-a"]["starred"], rows["sess-a"]["starred_open"]) == (True, False)
    assert (rows["sess-b"]["starred"], rows["sess-b"]["starred_open"]) == (True, True)
    assert _favourite(client, "sess-a", open=False).json()["open"] is False
    assert _by_key(client)["sess-b"]["starred_open"] is True


def test_unstarring_clears_the_star(client, projects_dir, state_dir):
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _favourite(client, "sess-a")
    r = _favourite(client, "sess-a", on=False)
    assert r.json() == {"ok": True, "key": "sess-a", "starred": False, "open": False}
    row = _by_key(client)["sess-a"]
    assert (row["starred"], row["starred_open"]) == (False, False)
    assert "sess-a" not in json.loads((state_dir / "favourites.json").read_text())


def test_favouriting_a_task_that_is_not_there_is_a_404(client):
    assert _favourite(client, "nope").status_code == 404


def test_favouriting_without_a_key_is_a_400(client):
    assert _favourite(client, "  ").status_code == 400


def test_favouriting_without_the_fused_header_is_refused(client, projects_dir,
                                                         state_dir):
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    assert _favourite(client, "sess-a", headers={}).status_code == 403
    assert not (state_dir / "favourites.json").exists()


def test_favouriting_with_neither_on_nor_open_is_refused(client, projects_dir, state_dir):
    """A bare `{key}` says nothing to set: 400, nothing written — the
    update-only shape (`on` omitted) needs `open`."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    r = client.post("/api/tasks/favourite", headers=_FUSED, json={"key": "sess-a"})
    assert r.status_code == 400
    assert "open" in r.json()["detail"]
    assert not (state_dir / "favourites.json").exists()


def test_favouriting_with_on_omitted_only_moves_open_on_a_starred_task(
        client, projects_dir, state_dir):
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    r = client.post("/api/tasks/favourite", headers=_FUSED,
                    json={"key": "sess-a", "open": True})
    assert r.status_code == 200, r.text
    assert r.json() == {"ok": True, "key": "sess-a", "starred": False, "open": False}
    assert not (state_dir / "favourites.json").exists(), "never re-stars"

    _favourite(client, "sess-a")
    r = client.post("/api/tasks/favourite", headers=_FUSED,
                    json={"key": "sess-a", "open": False})
    assert r.json() == {"ok": True, "key": "sess-a", "starred": True, "open": False}
    row = _by_key(client)["sess-a"]
    assert (row["starred"], row["starred_open"]) == (True, False)


def test_update_only_on_a_task_that_is_not_there_answers_not_starred(
        client, state_dir):
    """Closing and opening touch only a starred record: an unknown key has
    none, so both answer "not starred" from the store — no 404, nothing
    written."""
    for want in (False, True):
        r = client.post("/api/tasks/favourite", headers=_FUSED,
                        json={"key": "nope", "open": want})
        assert r.status_code == 200, r.text
        assert r.json() == {"ok": True, "key": "nope", "starred": False,
                            "open": False}
    assert not (state_dir / "favourites.json").exists()


def test_update_only_open_on_a_starred_orphan_is_a_404(
        client, projects_dir, state_dir):
    """A starred record whose row is gone has no card to open: `open: true`
    is a 404, and the real open favourite stays open."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _favourite(client, "sess-a")
    favs = json.loads((state_dir / "favourites.json").read_text())
    favs["ghost"] = {"at": 1.0, "open": False}
    (state_dir / "favourites.json").write_text(json.dumps(favs))
    r = client.post("/api/tasks/favourite", headers=_FUSED,
                    json={"key": "ghost", "open": True})
    assert r.status_code == 404, r.text
    after = json.loads((state_dir / "favourites.json").read_text())
    assert after["sess-a"]["open"] is True and after["ghost"]["open"] is False


def test_an_archive_filed_during_the_star_write_lands_closed(
        client, projects_dir, state_dir, monkeypatch):
    """The archived check runs under the favourites lock, inside the store's
    mutate: an archive filed after the route's own checks (the triage record
    is written between them and the write) still leaves no open card."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    real_set = tasks_store.set_favourite

    def set_favourite(*a, **k):
        sessions_mod.write_triage("sess-a", "archived")
        return real_set(*a, **k)

    monkeypatch.setattr(tasks_store, "set_favourite", set_favourite)
    r = _favourite(client, "sess-a", open=True)
    assert r.status_code == 200, r.text
    assert r.json() == {"ok": True, "key": "sess-a", "starred": True, "open": False}
    assert json.loads((state_dir / "favourites.json").read_text())["sess-a"]["open"] is False


def test_the_locked_archived_check_never_builds_rows(
        client, projects_dir, state_dir, monkeypatch):
    """The check the store asks under the favourites lock reads the filing
    records directly: `_task_rows`/`_collect` wait on `_BUILD_LOCK`, which the
    warm build holds while it files a missing-folder task — and that filing
    waits on the favourites lock (deadlock, CodeRabbit PR #2100)."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    real_set = tasks_store.set_favourite
    seen = []

    def boom(*a, **k):
        raise AssertionError("row build under the favourites lock")

    def set_favourite(key, on, open_=None, *a, force_closed=False, **k):
        assert callable(force_closed)
        with monkeypatch.context() as m:
            m.setattr(tasks_mod, "_task_rows", boom)
            m.setattr(tasks_mod, "_collect", boom)
            seen.append(force_closed())
            sessions_mod.write_triage(key, "archived")
            seen.append(force_closed())
            return real_set(key, on, open_, *a, force_closed=force_closed, **k)

    monkeypatch.setattr(tasks_store, "set_favourite", set_favourite)
    r = _favourite(client, "sess-a", open=True)
    assert r.status_code == 200, r.text
    assert r.json()["open"] is False
    assert seen == [False, True]


def test_the_on_disk_filing_check_reads_triage_and_key_filings(
        projects_dir, state_dir, monkeypatch):
    """`_filed_on_disk`: a session key reads its triage record, a session-less
    `pending:` key its key filing (`archived.json`) — no row build either way."""
    def boom(*a, **k):
        raise AssertionError("row build")

    monkeypatch.setattr(tasks_mod, "_task_rows", boom)
    monkeypatch.setattr(tasks_mod, "_collect", boom)
    assert tasks_mod._filed_on_disk("sess-a") is False
    sessions_mod.write_triage("sess-a", "archived")
    assert tasks_mod._filed_on_disk("sess-a") is True
    pending = tasks_store.PENDING_PREFIX + "e1"
    assert tasks_mod._filed_on_disk(pending) is False
    tasks_store.mark_archived(pending)
    assert tasks_mod._filed_on_disk(pending) is True
    # A key record never files a session key (`_row` never reads it there).
    tasks_store.mark_archived("sess-b")
    assert tasks_mod._filed_on_disk("sess-b") is False


def test_a_plain_star_opens_its_card_and_closes_the_other(
        client, projects_dir):
    """A star you just pressed is a card you want to see: it opens, and the
    favourite that was open closes."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _write_transcript(projects_dir, "sess-b", "/p", [_user("yo", T10)])
    _favourite(client, "sess-a")
    r = _favourite(client, "sess-b")
    assert r.json() == {"ok": True, "key": "sess-b", "starred": True, "open": True}
    rows = _by_key(client)
    assert (rows["sess-a"]["starred"], rows["sess-a"]["starred_open"]) == (True, False)
    assert (rows["sess-b"]["starred"], rows["sess-b"]["starred_open"]) == (True, True)


def test_starring_an_archived_task_records_it_closed(client, projects_dir,
                                                     state_dir):
    """An archived task gets its star but never an open card — even with
    `open: true` asked and nothing else open — and no error."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    client.post("/api/tasks/archive", headers=_FUSED, json={"key": "sess-a"})
    for body_open in (None, True):
        r = _favourite(client, "sess-a", open=body_open)
        assert r.status_code == 200, r.text
        assert r.json() == {"ok": True, "key": "sess-a", "starred": True,
                            "open": False}
    rec = json.loads((state_dir / "favourites.json").read_text())["sess-a"]
    assert rec["open"] is False
    row = _by_key(client)["sess-a"]
    assert (row["starred"], row["starred_open"]) == (True, False)


def test_starring_an_archived_task_leaves_the_open_favourite_alone(
        client, projects_dir):
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _write_transcript(projects_dir, "sess-b", "/p", [_user("yo", T10)])
    _favourite(client, "sess-a")
    client.post("/api/tasks/archive", headers=_FUSED, json={"key": "sess-b"})
    assert _favourite(client, "sess-b", open=True).json()["open"] is False
    assert _by_key(client)["sess-a"]["starred_open"] is True


def test_unstar_and_close_never_build_tasks(client, projects_dir, state_dir,
                                            monkeypatch):
    """Unstar, close, and an open on an unstarred key answer from the store
    alone — no `_collect`, no `_task_rows`."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _favourite(client, "sess-a")

    def boom(*_a, **_k):
        raise AssertionError("built tasks for a store-only write")

    monkeypatch.setattr(tasks_mod, "_collect", boom)
    monkeypatch.setattr(tasks_mod, "_task_rows", boom)
    r = client.post("/api/tasks/favourite", headers=_FUSED,
                    json={"key": "sess-a", "open": False})
    assert r.json() == {"ok": True, "key": "sess-a", "starred": True, "open": False}
    r = _favourite(client, "sess-a", on=False)
    assert r.json() == {"ok": True, "key": "sess-a", "starred": False, "open": False}
    r = client.post("/api/tasks/favourite", headers=_FUSED,
                    json={"key": "sess-a", "open": True})
    assert r.json() == {"ok": True, "key": "sess-a", "starred": False, "open": False}
    assert json.loads((state_dir / "favourites.json").read_text()) == {}


def test_a_corrupt_favourites_file_is_set_aside_on_the_next_star(
        client, projects_dir, state_dir):
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    (state_dir / "favourites.json").write_text("{oops")
    assert _by_key(client)["sess-a"]["starred"] is False
    assert _favourite(client, "sess-a").status_code == 200
    aside = list(state_dir.glob("favourites.json.corrupt-*"))
    assert len(aside) == 1 and aside[0].read_text() == "{oops"
    assert json.loads((state_dir / "favourites.json").read_text())["sess-a"]["open"] is True
    assert _by_key(client)["sess-a"]["starred"] is True


def test_an_empty_favourites_file_is_fine(client, projects_dir, state_dir):
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    (state_dir / "favourites.json").write_text("")
    assert _favourite(client, "sess-a").status_code == 200
    assert list(state_dir.glob("favourites.json.corrupt-*")) == []
    assert _by_key(client)["sess-a"]["starred"] is True


def test_a_task_with_no_session_cannot_be_starred(client, tmp_path, state_dir):
    _seed_schedule([_entry("e1", "tomorrow", T12, target=str(tmp_path))])
    key = _tasks(client)[0]["key"]
    assert key.startswith("pending:")
    r = _favourite(client, key)
    assert r.status_code == 400
    assert "started chat" in r.json()["detail"]
    assert not (state_dir / "favourites.json").exists()


def test_unstarring_an_unknown_key_is_ok(client):
    r = _favourite(client, "erased-long-ago", on=False)
    assert r.status_code == 200, r.text
    assert r.json() == {"ok": True, "key": "erased-long-ago", "starred": False,
                        "open": False}


def test_unstarring_drops_an_orphan_record_whose_row_is_gone(client, state_dir):
    (state_dir / "favourites.json").write_text(
        json.dumps({"ghost": {"at": 1.0, "open": True}}))
    assert _favourite(client, "ghost", on=False).status_code == 200
    assert json.loads((state_dir / "favourites.json").read_text()) == {}


def test_archiving_a_favourite_keeps_the_star_and_closes_its_card(
        client, projects_dir, state_dir):
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _favourite(client, "sess-a")
    r = client.post("/api/tasks/archive", headers=_FUSED, json={"key": "sess-a"})
    assert r.status_code == 200, r.text
    row = _by_key(client)["sess-a"]
    assert row["status"] == "archived"
    assert (row["starred"], row["starred_open"]) == (True, False)


def test_an_archived_favourite_cannot_be_reopened_by_an_open_only_write(
        client, projects_dir, state_dir):
    """`archive_task` closed the card; an `open: true` with `on` omitted
    (a fav ring press in a stale window) must not put it back."""
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _favourite(client, "sess-a")
    client.post("/api/tasks/archive", headers=_FUSED, json={"key": "sess-a"})
    r = client.post("/api/tasks/favourite", headers=_FUSED,
                    json={"key": "sess-a", "open": True})
    assert r.status_code == 409
    row = _by_key(client)["sess-a"]
    assert (row["starred"], row["starred_open"]) == (True, False)


def test_archiving_does_not_star_an_unstarred_task(client, projects_dir,
                                                   state_dir):
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    client.post("/api/tasks/archive", headers=_FUSED, json={"key": "sess-a"})
    assert not (state_dir / "favourites.json").exists()


def test_deleting_a_favourite_drops_its_record(client, projects_dir, state_dir):
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _favourite(client, "sess-a")
    r = client.post("/api/tasks/delete", headers=_FUSED, json={"key": "sess-a"})
    assert r.status_code == 200, r.text
    assert "sess-a" not in json.loads((state_dir / "favourites.json").read_text())


def test_erasing_a_favourite_drops_its_record(client, projects_dir, state_dir):
    _write_transcript(projects_dir, "sess-a", "/p", [_user("hi", T9)])
    _favourite(client, "sess-a")
    r = client.post("/api/tasks/erase", headers=_FUSED, json={"key": "sess-a"})
    assert r.status_code == 200, r.text
    assert "sess-a" not in json.loads((state_dir / "favourites.json").read_text())


def test_thread_reads_the_relocated_transcript_not_the_exit_stub(client, projects_dir):
    """EnterWorktree moved the conversation into the worktree's bucket, and the
    CLI's exit bookkeeping re-created the original bucket's `<sid>.jsonl` with
    no conversation in it. The stub's bucket sorts AFTER the worktree's (`-` <
    `/`), so a last-wins pass filed the task on the stub and the thread came
    back empty."""
    _write_transcript(projects_dir, "sess-a", "/repo", [
        _user("fix the CORS error", T9, uuid="a1"),
        _user("is it done?", T10, uuid="a2"),
    ], encoded="-repo--claude-worktrees-wt")
    stub = projects_dir / "-repo" / "sess-a.jsonl"
    stub.parent.mkdir(parents=True)
    stub.write_text("\n".join(json.dumps(r) for r in _EXIT_ROWS) + "\n")

    messages = client.get("/api/tasks/sess-a/messages").json()["messages"]
    assert [m["body"] for m in messages] == ["is it done?", "fix the CORS error"]


# ------------------------------------------- subagent worktrees (task-notification tag)

_SUB_WT = "/repo/.claude/worktrees/agent-a82c1"


def _notif(path=_SUB_WT):
    return ("<task-notification>\n<task-id>abc</task-id>\n<status>completed</status>\n"
            "</task-notification>\n<worktree><worktreePath>%s</worktreePath>"
            "<worktreeBranch>worktree-agent-a82c1</worktreeBranch></worktree>" % path)


def _wt_of(obj):
    rec = tasks_mod._new_scan()
    tasks_mod._absorb(rec, json.dumps(obj))
    return rec.get("worktrees", [])


def test_queue_operation_notification_records_subagent_worktree():
    assert _wt_of({"type": "queue-operation", "operation": "enqueue",
                   "content": _notif()}) == [_SUB_WT]


def test_queued_command_attachment_records_subagent_worktree():
    assert _wt_of({"type": "attachment", "attachment": {
        "type": "queued_command", "prompt": _notif(),
        "commandMode": "task-notification"}}) == [_SUB_WT]


def test_user_line_notification_records_subagent_worktree():
    assert _wt_of({"type": "user", "message": {"role": "user",
                   "content": _notif()}}) == [_SUB_WT]


def test_hook_context_and_request_blob_quoting_another_session_are_ignored():
    assert _wt_of({"type": "attachment", "attachment": {
        "type": "hook_additional_context", "content": [_notif()]}}) == []
    assert _wt_of({"type": "api-request-blob", "message": {"content": _notif()}}) == []


def test_notification_worktree_outside_managed_dir_is_not_recorded():
    assert _wt_of({"type": "queue-operation", "content": _notif("/repo/other/agent-x")}) == []
