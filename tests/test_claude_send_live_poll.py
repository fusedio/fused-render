"""A `_send` into an already-live session must not be reported `done` by the
very first poll that follows it.

`sendMessage` (template.html) takes the `live_host` -> `action:"send"` branch
for a follow-up typed while a turn is still streaming, then immediately calls
`pollLoop(run_id)`. At that instant `out.jsonl` still ends with the PREVIOUS
turn's `result` row — the session host has not drained the inbox yet (up to
`_DRAIN_INTERVAL_SECONDS`), and even once it has, the CLI has not echoed the
follow-up back yet either. `_poll`'s `idle = t == "result"` reads that stale
tail as "this turn is over" and `done = idle or not alive` believes it: the
page renders the PREVIOUS turn's reply as the answer to the new message and
stops polling, so the real reply never arrives.

`_send` now leaves a marker (`run_dir/pending_echo`) that `_poll` will not
report `done` for on `idle` grounds until it has actually seen the follow-up's
own `--replay-user-messages` echo (`_starts_new_turn`) — a dead process still
ends the poll regardless, so a crash mid-follow-up cannot hang the page
forever waiting for an echo that will never come.
"""
import importlib.util
import json
import os

import pytest

AGENT_DIR = os.path.join("fused_render", "claude_agent")


def _load(name):
    path = os.path.join(AGENT_DIR, name + ".py")
    spec = importlib.util.spec_from_file_location("claude_" + name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture
def agent():
    return _load("agent")


@pytest.fixture
def run_dir(tmp_path):
    d = tmp_path / "runs" / "run"
    (d / "perm").mkdir(parents=True)
    (d / "appstate").mkdir(parents=True)
    return d


def _write(run_dir, rows):
    body = "".join(json.dumps(r) + "\n" for r in rows)
    (run_dir / "out.jsonl").write_text(body, encoding="utf-8")


def _result_row(text, session="s"):
    return {"type": "result", "session_id": session, "result": text}


def _user_row(text):
    return {"type": "user", "message": {"role": "user",
            "content": [{"type": "text", "text": text}]}}


def _text_row(chunk):
    return {"type": "stream_event", "event": {
        "type": "content_block_delta",
        "delta": {"type": "text_delta", "text": chunk}}}


def _setup(agent, run_dir, alive=True):
    agent.RUNS = str(run_dir.parent)
    agent._alive = lambda _run_dir: alive
    agent._pid_alive = lambda _pid: alive
    with open(run_dir / "host.json", "w", encoding="utf-8") as fh:
        json.dump({"pid": 4242, "session_id": "s", "file": "", "mode": "",
                   "model": "", "effort": "", "read_dirs": []}, fh)


def test_a_send_into_a_live_session_is_not_believed_done_before_its_echo(
        agent, run_dir):
    # Turn one already finished; this is exactly what out.jsonl looks like the
    # instant a follow-up is sent into a session that just replied.
    _write(run_dir, [_user_row("turn one"), _text_row("Turn one answer."),
                      _result_row("Turn one answer.")])
    _setup(agent, run_dir)

    sent = agent._send("run", "second message", "")
    assert sent == {"sent": True}

    # The host has not drained the inbox yet, let alone gotten an echo back
    # from the CLI — out.jsonl is untouched since the send.
    first_poll = agent._poll("run")
    assert first_poll["done"] is False, (
        "a send into a live session must not be believed done before its "
        "own echo lands — otherwise the previous turn's reply renders as "
        "the answer to the new message and the real reply never arrives")
    # `done` being false is not enough on its own: `rows` (from
    # `_read_current_turn`) is still windowed off the OLD cursor while the
    # echo is pending, so `text`/`segments` built off those rows are still
    # turn one's own content. A page's pollLoop paints whatever a non-done
    # poll hands back into a fresh bubble regardless of `done` — so leaving
    # these non-empty would paint turn one's reply as the answer to the new
    # message, then leave it on screen until the new turn's own tokens
    # started arriving.
    assert first_poll["text"] == "", (
        "a poll with a pending echo must not hand back the PREVIOUS turn's "
        "text — a page renders it into a fresh bubble regardless of `done`")
    assert first_poll["segments"] == [], (
        "same as `text` above — a pending echo must blank `segments` too")

    # Once the follow-up's own echo lands (and, later, its result), `done`
    # must resolve normally again.
    (run_dir / "out.jsonl").open("a", encoding="utf-8").write(
        json.dumps(_user_row("second message")) + "\n")
    second_poll = agent._poll("run")
    assert second_poll["done"] is False, "the new turn is still streaming"

    (run_dir / "out.jsonl").open("a", encoding="utf-8").write(
        "".join(json.dumps(r) + "\n" for r in [
            _text_row("Turn two answer."), _result_row("Turn two answer.")]))
    third_poll = agent._poll("run")
    assert third_poll["done"] is True
    assert third_poll["text"] == "Turn two answer."


def test_a_dead_process_still_ends_the_poll_even_with_a_pending_echo(
        agent, run_dir):
    """A crash between `_send` writing the inbox entry and the CLI ever
    reading it must not hang the page waiting for an echo that will never
    come — liveness is still the hard stop."""
    _write(run_dir, [_user_row("turn one"), _text_row("Turn one answer."),
                      _result_row("Turn one answer.")])
    _setup(agent, run_dir, alive=True)

    sent = agent._send("run", "second message", "")
    assert sent == {"sent": True}

    agent._alive = lambda _run_dir: False
    poll = agent._poll("run")
    assert poll["done"] is True


def _system_row(subtype):
    return {"type": "system", "subtype": subtype, "session_id": "s"}


def test_the_clis_turn_preamble_does_not_lift_the_echo_blank(agent, run_dir):
    """Claude Code 2.1.29x writes `system/init` and `system/status` the moment
    it picks a follow-up off stdin — BEFORE the `--replay-user-messages` echo.
    Read as "the run speaking", they flipped `idle` off and lifted the
    `pending_echo` blank, so every poll until the cursor stepped past the echo
    handed the page the PREVIOUS turn's reply, in full and with no seam: the
    previous answer flashed into the new bubble (Akshil, 2026-10-14)."""
    _write(run_dir, [_user_row("turn one"), _text_row("Turn one answer."),
                     _result_row("Turn one answer.")])
    _setup(agent, run_dir)
    assert agent._send("run", "second message", "") == {"sent": True}
    with (run_dir / "out.jsonl").open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(_system_row("hook_started")) + "\n")
        fh.write(json.dumps(_system_row("init")) + "\n")
        fh.write(json.dumps(_system_row("status")) + "\n")
    poll = agent._poll("run")
    assert poll["done"] is False
    assert poll["text"] == "" and poll["segments"] == [], (
        "`init`/`status` are the CLI picking the message up, not a reply — "
        "the previous turn must stay blanked until the echo lands")
    # The echo: the window still opens on turn one for this one poll (the
    # cursor steps on the NEXT read), so the seam is what tells the page where
    # its own turn begins.
    with (run_dir / "out.jsonl").open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(_user_row("second message")) + "\n")
    poll = agent._poll("run")
    assert poll["done"] is False
    assert poll["text"] == "Turn one answer."
    assert poll["turn_breaks"] == [{"segments": 1, "text": len("Turn one answer.")}]
    with (run_dir / "out.jsonl").open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(_text_row("Turn two answer.")) + "\n")
    poll = agent._poll("run")
    assert poll["text"] == "Turn two answer." and poll["turn_breaks"] == []


def test_the_preamble_still_reopens_the_turn_when_no_send_is_pending(
        agent, run_dir):
    """The preamble exemption is scoped to the `pending_echo` window. With no
    send outstanding, `init` after a `result` is the run waking up (a D415
    wake whose hooks fire first, a slow SessionStart hook) and the turn must
    read open at once — otherwise `done` is True across the hook window."""
    _write(run_dir, [_user_row("turn one"), _text_row("Turn one answer."),
                     _result_row("Turn one answer."),
                     _system_row("hook_started"), _system_row("init")])
    _setup(agent, run_dir)
    assert not (run_dir / "pending_echo").exists()
    assert agent._poll("run")["done"] is False


def test_an_echo_landing_between_the_rows_read_and_the_tail_scan_keeps_the_turn_open(
        agent, run_dir, monkeypatch):
    """`_poll` reads the window first and scans the `pending_echo` tail after.
    If the echo lands in between, the window ends on the preamble alone
    (which the gate told `idle` to ignore) while the tail already has the
    echo — so the gate lifts, and without the tail re-opening the turn the
    poll reported `done` with the previous reply as the new turn's text."""
    _write(run_dir, [_user_row("turn one"), _text_row("Turn one answer."),
                     _result_row("Turn one answer.")])
    _setup(agent, run_dir)
    assert agent._send("run", "second message", "") == {"sent": True}
    with (run_dir / "out.jsonl").open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(_system_row("init")) + "\n")
        fh.write(json.dumps(_system_row("status")) + "\n")
    real = agent._read_current_turn

    def read_then_echo_lands(*args, **kwargs):
        out = real(*args, **kwargs)
        with (run_dir / "out.jsonl").open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(_user_row("second message")) + "\n")
        return out
    monkeypatch.setattr(agent, "_read_current_turn", read_then_echo_lands)
    poll = agent._poll("run")
    assert poll["done"] is False
    # Still BLANK: the window this payload was built from has no echo and no
    # seam, so handing it over would paint the previous reply (Bugbot). The
    # marker stays for the next poll, whose window carries the echo.
    assert poll["text"] == "" and poll["segments"] == [] and poll["turn_breaks"] == []
    assert (run_dir / "pending_echo").exists()
    monkeypatch.setattr(agent, "_read_current_turn", real)
    poll = agent._poll("run")
    assert poll["done"] is False
    assert poll["text"] == "Turn one answer."
    assert poll["turn_breaks"] == [{"segments": 1, "text": len("Turn one answer.")}]
    assert not (run_dir / "pending_echo").exists()


def test_a_whole_turn_landing_in_the_tail_is_not_finalised_from_the_old_window(
        agent, run_dir, monkeypatch):
    """Same race, but the tail also holds the new turn's text and `result`:
    reporting `done` off a window that still holds the PREVIOUS reply would
    finalise the wrong text (CodeRabbit, PR #1650). Pending now; the next
    poll's window has the whole new turn and ends it properly."""
    _write(run_dir, [_user_row("turn one"), _text_row("Turn one answer."),
                     _result_row("Turn one answer.")])
    _setup(agent, run_dir)
    assert agent._send("run", "second message", "") == {"sent": True}
    with (run_dir / "out.jsonl").open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(_system_row("init")) + "\n")
    real = agent._read_current_turn

    def read_then_turn_lands(*args, **kwargs):
        out = real(*args, **kwargs)
        with (run_dir / "out.jsonl").open("a", encoding="utf-8") as fh:
            for r in (_user_row("second message"), _text_row("Turn two answer."),
                      _result_row("Turn two answer.")):
                fh.write(json.dumps(r) + "\n")
        return out
    monkeypatch.setattr(agent, "_read_current_turn", read_then_turn_lands)
    poll = agent._poll("run")
    assert poll["done"] is False and poll["text"] == ""
    monkeypatch.setattr(agent, "_read_current_turn", real)
    poll = agent._poll("run")
    assert poll["done"] is True
    assert poll["text"] == "Turn one answer.Turn two answer."
    assert poll["turn_breaks"] == [{"segments": 1, "text": len("Turn one answer.")}]


def test_a_repeated_message_landing_in_the_tail_is_not_matched_to_its_older_echo(
        agent, run_dir, monkeypatch):
    """Same race, same words twice: the window already holds turn one's echo
    of "again", shaped exactly like the one the tail just found. Matching by
    value lifted the gate off the OLD echo and finalised turn one's reply as
    the answer (Bugbot/CodeRabbit, PR #1650); matching by file position does
    not."""
    _write(run_dir, [_user_row("again"), _text_row("Turn one answer."),
                     _result_row("Turn one answer.")])
    _setup(agent, run_dir)
    assert agent._send("run", "again", "") == {"sent": True}
    with (run_dir / "out.jsonl").open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(_system_row("init")) + "\n")
    real = agent._read_current_turn

    def read_then_turn_lands(*args, **kwargs):
        out = real(*args, **kwargs)
        with (run_dir / "out.jsonl").open("a", encoding="utf-8") as fh:
            for r in (_user_row("again"), _text_row("Turn two answer."),
                      _result_row("Turn two answer.")):
                fh.write(json.dumps(r) + "\n")
        return out
    monkeypatch.setattr(agent, "_read_current_turn", read_then_turn_lands)
    poll = agent._poll("run")
    assert poll["done"] is False and poll["text"] == ""
    assert (run_dir / "pending_echo").exists()
    monkeypatch.setattr(agent, "_read_current_turn", real)
    poll = agent._poll("run")
    assert poll["done"] is True
    assert poll["text"] == "Turn one answer.Turn two answer."


_ABORTED = {"type": "result", "subtype": "error_during_execution",
            "is_error": True, "session_id": "s"}


def _mark_send_now(run_dir, offset):
    (run_dir / "send_now").write_text(str(offset), encoding="utf-8")


def test_a_send_now_abort_is_no_error_whatever_the_poll_window(
        agent, run_dir):
    # Ctrl+X: the CLI aborts the running turn (an `error_during_execution`
    # result with no text) and runs the queued line next. The marker the
    # send-now action left names that abort, so a poll whose window ends ON it
    # reports no error, and so does one that also holds the next turn.
    _write(run_dir, [_user_row("turn one"), _text_row("Partial.")])
    _mark_send_now(run_dir, (run_dir / "out.jsonl").stat().st_size)
    _setup(agent, run_dir)
    with (run_dir / "out.jsonl").open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(_ABORTED) + "\n")

    poll = agent._poll("run")
    assert poll["error"] == ""

    with (run_dir / "out.jsonl").open("a", encoding="utf-8") as fh:
        for r in (_user_row("now"), _text_row("Answer."),
                  _result_row("Answer.")):
            fh.write(json.dumps(r) + "\n")
    poll = agent._poll("run")
    assert poll["done"] is True
    assert poll["error"] == ""


def test_an_abort_without_a_send_now_marker_is_still_an_error(agent, run_dir):
    _write(run_dir, [_user_row("turn one"), _text_row("Partial."), _ABORTED])
    _setup(agent, run_dir)

    assert agent._poll("run")["error"] != ""


def test_only_the_first_abort_after_a_send_now_is_cleared(agent, run_dir):
    _write(run_dir, [_user_row("turn one"), _text_row("Partial.")])
    _mark_send_now(run_dir, (run_dir / "out.jsonl").stat().st_size)
    _setup(agent, run_dir)
    with (run_dir / "out.jsonl").open("a", encoding="utf-8") as fh:
        for r in (_ABORTED, _user_row("now"), _text_row("Half."),
                  {**_ABORTED, "result": "boom"}):
            fh.write(json.dumps(r) + "\n")

    assert agent._poll("run")["error"] == "boom"


def test_a_stop_after_a_send_now_keeps_its_error(agent, run_dir):
    _write(run_dir, [_user_row("turn one"), _text_row("Partial.")])
    _mark_send_now(run_dir, (run_dir / "out.jsonl").stat().st_size)
    (run_dir / "cancelled").write_text("1", encoding="utf-8")
    _setup(agent, run_dir)
    with (run_dir / "out.jsonl").open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(_ABORTED) + "\n")

    assert agent._poll("run")["error"] != ""


def test_a_real_error_followed_by_a_good_turn_still_reports_the_error(
        agent, run_dir):
    failed = {"type": "result", "subtype": "success", "is_error": True,
              "result": "boom", "session_id": "s"}
    _write(run_dir, [_user_row("turn one"), _text_row("Partial."), failed,
                      _user_row("now"), _text_row("Answer."),
                      _result_row("Answer.")])
    _setup(agent, run_dir)

    poll = agent._poll("run")
    assert poll["done"] is True
    assert poll["error"] == "boom"


def test_a_subagent_jobs_notification_is_bookkeeping_even_when_its_start_is_before_the_window(
        agent, run_dir):
    # The `task_started` (owned by a background subagent) sits before the
    # cursor an earlier poll left, so the window holds only the
    # `task_notification`, which names nothing but the task id.
    started = {"type": "system", "subtype": "task_started", "task_id": "b1",
               "owned_by_subagent": True}
    note = {"type": "system", "subtype": "task_notification", "task_id": "b1",
            "status": "completed"}
    rows = [_user_row("turn one"), _text_row("One."), _result_row("One."),
            started, _user_row("two"), _text_row("Two."), _result_row("Two.")]
    _write(run_dir, rows)
    _setup(agent, run_dir)
    assert agent._poll("run")["done"] is True

    _write(run_dir, rows + [note])
    assert agent._poll("run")["done"] is True


def test_the_echo_of_one_line_does_not_lift_the_gate_for_a_later_one(agent, run_dir):
    """Two follow-ups sent before either is echoed leave two offsets in the
    marker; the first echo alone keeps the gate up, the second lifts it."""
    _write(run_dir, [_user_row("turn one"), _text_row("Turn one answer."),
                     _result_row("Turn one answer.")])
    _setup(agent, run_dir)
    assert agent._send("run", "line A", "") == {"sent": True}
    assert agent._send("run", "line B", "") == {"sent": True}
    assert len((run_dir / "pending_echo").read_text().split()) == 2
    with (run_dir / "out.jsonl").open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(_user_row("line A")) + "\n")
    agent._poll("run")
    assert (run_dir / "pending_echo").exists(), "line B is still unechoed"
    with (run_dir / "out.jsonl").open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(_user_row("line B")) + "\n")
    agent._poll("run")
    assert not (run_dir / "pending_echo").exists()


def test_a_resend_of_the_same_client_uuid_adds_no_outstanding_send(agent, run_dir):
    _write(run_dir, [_user_row("turn one"), _result_row("Turn one answer.")])
    _setup(agent, run_dir)
    uid = "11111111-2222-4333-8444-555555555555"
    assert agent._send("run", "line A", "", client_uuid=uid) == {"sent": True}
    assert agent._send("run", "line A", "", client_uuid=uid) == {"sent": True}
    assert len((run_dir / "pending_echo").read_text().split()) == 1


def test_a_result_after_the_first_echo_keeps_the_gate_while_a_line_is_undrained(
        agent, run_dir):
    """A and B sent mid-turn; the CLI echoes A and ends that turn before the
    host drained B. The turn is not done: B is still in the inbox."""
    _write(run_dir, [_user_row("turn one"), _result_row("Turn one answer.")])
    _setup(agent, run_dir)
    assert agent._send("run", "line A", "") == {"sent": True}
    assert agent._send("run", "line B", "") == {"sent": True}
    with (run_dir / "out.jsonl").open("a", encoding="utf-8") as fh:
        for r in (_user_row("line A"), _text_row("A."), _result_row("A.")):
            fh.write(json.dumps(r) + "\n")
    polled = agent._poll("run")
    assert polled["done"] is False
    assert (run_dir / "pending_echo").exists()


def test_a_send_taken_back_by_unqueue_no_longer_holds_the_turn_open(
        agent, run_dir):
    """↑ takes a follow-up back before the CLI reads it, so its echo never
    comes. The take-back appends a cancel token (never rewriting the file a
    concurrent `_send` appends to), and the poll then waits for one echo
    fewer: none here, so the finished turn reads done again."""
    _write(run_dir, [_user_row("turn one"), _text_row("Turn one answer."),
                      _result_row("Turn one answer.")])
    _setup(agent, run_dir)
    agent._send("run", "second message", "", client_uuid="take-back-1")
    assert agent._poll("run")["done"] is False

    assert agent._unqueue("run", "take-back-1")["cancelled"] is True
    marker = (run_dir / "pending_echo").read_text(encoding="utf-8").split()
    assert len(marker) == 2 and marker[-1] == agent._ECHO_CANCELLED
    poll = agent._poll("run")
    assert poll["done"] is True
    assert not (run_dir / "pending_echo").exists()
