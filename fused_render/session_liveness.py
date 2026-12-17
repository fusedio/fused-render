"""Is a Claude Code session mid-turn RIGHT NOW — read off its transcript.

One question, asked from three places that had no way to share it:

* the sessions router (`server/routers/claude_sessions.py`) paints a `running`
  badge in the Inbox and the Board,
* the Tasks router (`server/routers/tasks.py`) uses the same answer to decide
  whether a thread's newest message still has a turn open,
* **the scheduler** (`fused_render/schedule.py`) must not resume a conversation
  the user is typing into, because two `claude --resume S` processes append to
  one transcript and the transcript is the session.

The third one is why this module exists rather than the rule staying where it
was. `schedule.py` may not import anything under `fused_render.server` — the
router imports the schedule, and `server/__init__` -> `app.py` -> routers would
close the loop. The other way out was to duplicate the rule locally, the way
`claude_artifacts.py` duplicates `CLAUDE_DIR`; that is right for a two-line
constant and wrong here, because the rule is not a constant. It is a tail read,
a housekeeping-record filter, a turn_duration special case and two windows, and
a scheduler that disagreed with the badge by even one of those would defer a
message the page says is safe (or, worse, send one it says is not). One copy,
one answer.

**The rule, stated once.** A transcript's mtime alone lies: Claude Code appends
housekeeping records (away summaries, turn timing, last-prompt) after the turn
is over, so a file touched two seconds ago may belong to a session that has been
idle for an hour. So the last 16KB is read and walked BACKWARDS to the newest
record that is not housekeeping; that record's timestamp is the activity. A
`turn_duration` record newer than any real message is the explicit "the turn
just ended" marker and reports 0.0, which no window can make live. Activity
inside 45 seconds is running. A file nothing has touched in 90 seconds skips
the read entirely — it is stale either way, and the read would only be deciding
what kind of stale.

Nothing here raises. An unreadable transcript, a vanished file, a truncated
line: every one of them answers "not running", because the two callers that
matter both degrade the same way — a badge that stays dark, and a scheduled
message that goes rather than waits for a turn nobody can see.
"""
from __future__ import annotations

import glob
import json
import os
import re
import time
from datetime import datetime, timezone

_EPOCH = datetime.fromtimestamp(0, timezone.utc)

from fused_render.agent_backends import roots
from fused_render.tasks_store import (
    holds_conversation, is_interrupt_mark, leading_machinery_tag)

# Claude Code's projects dir (CLAUDE_CONFIG_DIR wins where set —
# `agent_roots.claude_dir`). Module-level so a test can monkeypatch
# PROJECTS_DIR at a tmp dir, which is how every other transcript reader here
# is tested; `transcript_path` walks `roots.projects_roots(PROJECTS_DIR)`, so
# the Copilot root rides beside whatever this says.
CLAUDE_DIR = roots.claude_dir()
PROJECTS_DIR = os.path.join(CLAUDE_DIR, "projects")

# Entry types Claude Code appends to a transcript after the turn is over (idle
# housekeeping: away summaries, turn timing, last-prompt records). These bump
# the file mtime but don't mean a session is active.
HOUSEKEEPING_TYPES = {"system", "last-prompt", "summary"}

RUNNING_WINDOW_SEC = 45  # same rule as the inbox UI: fresh activity = running
# An API-error row is the turn's end only once nothing has followed it for this
# long: Claude Code also writes `isApiErrorMessage` rows for failures it
# recovers from in the same turn (output-token recovery, a fallback model
# after repeated 529s), and the next row of the turn lands within seconds.
API_ERROR_QUIET_SEC = 10
STALE_TAIL_SEC = 90      # older than this, the tail can't make it "running"
TAIL_BYTES = 16384

# How much newer than a RECORDED VERDICT the tail must be before it stops being
# the finished turn's own closing echo and starts being evidence of new work.
#
# It lives here for the same reason the running rule does: two readers ask it,
# and a second copy that disagreed by a second would make them disagree about a
# run. The Tasks router weighs it against `turn_at` to decide whether a row
# still reads In Progress (`_verdict_outvotes_live`); the scheduler weighs it
# against the same stamp to decide whether the per-session hold is holding a
# message against a turn that has already ended (`schedule._verdict_echo`).
# Neither may import the other — the router imports the schedule, and the
# schedule may not import anything under `fused_render.server` — and this
# module is already the place both of them reach for a transcript fact.
#
# 15s, widened from 5s on 2026-08-21 and unchanged since: five seconds covered
# only the watcher's ordering jitter, and the CLI's teardown is slower than
# that on a busy machine. It is the largest window that still lets a session
# which is GENUINELY still working keep its vote — sustained work appends
# records continuously, so its tail runs past any fixed window, while an echo
# is a handful of rows and stops.
VERDICT_ECHO_SEC = 15.0


def parse_ts(ts) -> datetime | None:
    """Transcript timestamp -> aware UTC datetime, or None. Naive values are
    read as UTC so output doesn't depend on the server's local zone."""
    if not isinstance(ts, str) or not ts:
        return None
    try:
        dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt


def tail_activity(path: str, mtime: float,
                  now: float | None = None) -> tuple[float, datetime | None]:
    """(activity timestamp, last real activity time) from a 16KB tail read.

    Same rule as the retired sessions inbox's `_activity_mtime`: housekeeping appends
    bump the file mtime but aren't activity, and a `turn_duration` entry newer
    than any real message means the turn just ended — the session is idle right
    now, so it reports 0.0 rather than letting the 45s window keep the badge
    lit.
    """
    try:
        with open(path, "rb") as f:
            f.seek(0, os.SEEK_END)
            size = f.tell()
            f.seek(max(0, size - TAIL_BYTES))
            chunk = f.read().decode("utf-8", "replace")
    except OSError:
        return mtime, None
    lines = [ln for ln in chunk.split("\n") if ln.strip()]
    if size > TAIL_BYTES and lines:
        lines = lines[1:]  # drop the partial first line from mid-file seek
    activity: float | None = None
    last: datetime | None = None
    for line in reversed(lines):
        try:
            obj = json.loads(line)
        except ValueError:
            if activity is None:
                activity = mtime  # partial last line: a write is in flight
            continue
        if obj.get("type") in HOUSEKEEPING_TYPES:
            if activity is None and obj.get("subtype") == "turn_duration":
                activity = 0.0
            continue
        ts = obj.get("timestamp")
        if not ts:
            continue
        dt = parse_ts(ts)
        if dt is None:
            if activity is None:
                activity = mtime
            continue
        last = dt
        if activity is None:
            # An API-error row that nothing has followed for a while is the
            # CLI's last word on a run that died on it (a past-due
            # subscription): the fresh timestamp is no sign of a turn in
            # flight. Sooner than that it may be a failure the turn recovers
            # from, so it reads as activity like any row.
            ended = (obj.get("type") == "assistant"
                     and not obj.get("isSidechain")
                     and _is_api_error_row(obj)
                     and (time.time() if now is None else now) - dt.timestamp()
                     >= API_ERROR_QUIET_SEC)
            activity = 0.0 if ended else dt.timestamp()
        break
    # nothing but housekeeping in the tail — not real activity
    return (0.0 if activity is None else activity), last


def transcript_running(path: str, now: float) -> tuple[bool, float]:
    """(is this transcript's session mid-turn, when it was last active).

    The whole rule in one call, including the stale fast path. A path that is
    empty, missing, or unreadable answers `(False, 0.0)` — a caller deciding
    whether to defer a message must never be stopped by a file it cannot read.
    """
    if not path:
        return False, 0.0
    try:
        mtime = os.path.getmtime(path)
    except OSError:
        return False, 0.0
    if now - mtime > STALE_TAIL_SEC:
        return False, mtime
    activity, last = tail_activity(path, mtime, now)
    running = (now - activity) < RUNNING_WINDOW_SEC
    return running, (last.timestamp() if last is not None else mtime)


def _user_parts(obj: dict) -> list[str]:
    """The words of a `type: user` record, ONE ENTRY PER BLOCK — a string body
    as a single entry; for a list body every `text` block and every
    `tool_result` (its string body, or its own `text` blocks joined).

    Per block rather than joined, because the interrupt marker is matched
    exactly and a Stop that cuts off several PARALLEL tools writes one user row
    with one marker per tool (Bugbot, PR #1285): joined, that text matches
    nothing and the turn read as open for STALE_TAIL_SEC — the bug again.

    The tool_result half is for the interrupt marker: Esc during a tool call is
    written by Claude Code as `[{"type": "tool_result", "content": "[Request
    interrupted by user for tool use]"}]` — the marker travels as the result of
    the tool it cut off, not as a text block — as a string, or as a list with
    one text block (both shapes seen in local transcripts, review 2026-09-21).
    A real tool_result carries the tool's output, which is never equal to the
    marker after a strip."""
    message = obj.get("message")
    content = message.get("content") if isinstance(message, dict) else None
    if isinstance(content, str):
        return [content]
    if not isinstance(content, list):
        return []
    parts: list[str] = []
    for b in content:
        if not isinstance(b, dict):
            continue
        if b.get("type") == "text":
            parts.append(str(b.get("text") or ""))
        elif b.get("type") == "tool_result":
            inner = b.get("content")
            if isinstance(inner, str):
                parts.append(inner)
            elif isinstance(inner, list):
                parts.append("\n".join(
                    str(x.get("text") or "") for x in inner
                    if isinstance(x, dict) and x.get("type") == "text"))
    return parts


# THE CLI'S OWN ENVELOPE ROWS, recorded as `type: user`: a slash command
# (`<command-name>/model`), what it printed (`<local-command-stdout>`), a `!`
# shell line and its output (`<bash-input>`/`<bash-stdout>`). Housekeeping,
# not a prompt — a row that leads with one is stepped over like a `mode`
# record. The table is tasks_store's (`_MACHINERY_DROP`, measured there), read
# through `leading_machinery_tag` so the two readers cannot drift; the ONE
# exception is named here: `<task-notification>` is the harness waking the
# agent, and that IS a turn. Measured on the local corpus (review, 2026-09-21,
# 1328 transcripts): every `<command-name>` row is a built-in, and `/clear` —
# the one that most often ends a file — writes no output row after itself, so
# it has to be skipped on its own or every `/clear` reads as a turn awaiting a
# reply for STALE_TAIL_SEC.
_OPENS_A_TURN = frozenset(("task-notification",))


def _turn_open_by_user_row(parts: list[str]) -> bool | None:
    """What a `type: user` row says about the turn: True (open), False (closed),
    or None (housekeeping — keep walking).

    * ANY block that is the interrupt marker: a turn that ENDED (see
      `transcript_turn_open`) — one Stop cuts off every tool that was in
      flight, and the row carries a marker per tool,
    * a CLI envelope other than a task-notification: skip,
    * anything else — typed words, a `tool_result` being fed back: open.
    """
    if any(is_interrupt_mark(part) for part in parts):
        return False
    text = "\n".join(parts)
    tag = leading_machinery_tag(text)
    if tag and tag not in _OPENS_A_TURN:
        return None
    return True


def transcript_turn_open(path: str, now: float, *,
                         interrupt_closes: bool = True) -> bool:
    """Is a turn open in this transcript RIGHT NOW — by its last message, not a
    window (D415).

    A second rule, deliberately, and the difference is the question. The 45s
    window above answers "has this session been active recently", which is the
    right shape for a BADGE in a list of sessions: it is a summary, a little
    lag rounds off invisibly, and the cost of being late is nothing.
    `transcript_turn_open` answers "is a reply being written into this file
    while I watch", for a chat that has the conversation OPEN and is showing a
    shimmering working line under it. There a window is not lag, it is a lie
    told for its whole length — measured with the app's own chat (Akshil,
    2026-08-21, a `claude --resume` driven from a terminal): the reply landed
    and the line kept shimmering for the balance of the 45 seconds, because a
    non-interactive run writes no `turn_duration` record for `tail_activity` to
    find and nothing else says the turn ended.

    So this reads the last MESSAGE instead of the clock. Walking the tail back
    to the newest `user`/`assistant` row:

    * an **assistant** row with no `tool_use` block is a reply that finished —
      the transcript's version of `_poll`'s `result`, and the same test that
      makes `done` per-turn there,
    * an **assistant** row carrying `tool_use`, or a **user** row (a prompt, or
      a `tool_result` being fed back), is a turn still in flight,
    * EXCEPT the CLI's own interrupt marker ("[Request interrupted by user]",
      a `user` row the stop button leaves as the last word): that is a turn
      that ENDED, and a slash command's envelope rows are housekeeping to skip
      (`_turn_open_by_user_row`) — both only when `interrupt_closes` is True,
    * no message at all in the tail is not evidence of one running.

    `now` still matters for exactly one thing: a turn that was OPEN when its
    process died stays open in the file forever — a terminal closed mid-reply
    leaves a user row as the last word. `STALE_TAIL_SEC` is the ceiling on how
    long that lie may stand, and it is the same ceiling the window rule uses.
    """
    if not path:
        return False
    try:
        mtime = os.path.getmtime(path)
    except OSError:
        return False
    if now - mtime > STALE_TAIL_SEC:
        return False   # nobody has written in a minute and a half; not mid-turn
    lines = _tail_lines(path)
    if lines is None:
        return False
    return _last_turn_row(lines, interrupt_closes=interrupt_closes)[0]


def _tail_lines(path: str) -> list[str] | None:
    """The non-blank lines of the last TAIL_BYTES of `path`, the partial first
    line of a mid-file seek dropped; None when the file cannot be read."""
    try:
        with open(path, "rb") as f:
            f.seek(0, os.SEEK_END)
            size = f.tell()
            f.seek(max(0, size - TAIL_BYTES))
            chunk = f.read().decode("utf-8", "replace")
    except OSError:
        return None
    lines = [ln for ln in chunk.split("\n") if ln.strip()]
    if size > TAIL_BYTES and lines:
        lines = lines[1:]  # partial first line from the mid-file seek
    return lines


def _last_turn_row(lines: list[str], *,
                   interrupt_closes: bool = True) -> tuple[bool, dict | None]:
    """(is the turn open, the row that decided it) — the walk
    `transcript_turn_open` documents, shared with `session_last_turn` so the
    two cannot disagree about which row is the last word. The row is None when
    nothing decided it (no message in the tail: closed) or when a half-written
    last line did (open)."""
    return _last_turn_of(_parse_lines(lines), interrupt_closes=interrupt_closes)


# An unparsable line, kept in place: walking back, it is a write in flight.
_UNPARSABLE = {"_unparsable": True}


def _parse_lines(lines: list[str]) -> list[dict]:
    rows: list[dict] = []
    for line in lines:
        try:
            obj = json.loads(line)
        except ValueError:
            rows.append(_UNPARSABLE)
            continue
        if isinstance(obj, dict):
            rows.append(obj)
    return rows


def _last_turn_of(rows: list[dict], *, interrupt_closes: bool = True,
                  main_only: bool = False) -> tuple[bool, dict | None]:
    """`_last_turn_row` over rows already parsed (`_parse_lines`).

    `main_only` also steps over SIDECHAIN assistant rows — a background
    subagent's own `tool_use` written after the main turn's reply is that
    subagent working, not the main turn still open. `session_last_turn` asks
    how the MAIN turn ended; the live rule keeps reading any write as one."""
    for obj in reversed(rows):
        if obj is _UNPARSABLE:
            # A half-written last line IS a write in flight — the one case where
            # unparsable is itself the answer.
            return True, None
        kind = obj.get("type")
        if kind == "user":
            # The CLI's own notes to itself — the "Caveat: the messages below
            # were generated while running local commands" row is `isMeta`,
            # a subagent's brief is `isSidechain`. Neither is the reader
            # speaking; every other transcript reader here skips them too.
            if obj.get("isMeta") or obj.get("isSidechain"):
                continue
            if not interrupt_closes:
                return True, obj   # the strict reading: any user row is a turn
            parts = _user_parts(obj)
            # THE STOP BUTTON'S OWN ROW IS A TURN THAT ENDED, NOT ONE IN FLIGHT
            # (Akshil, 2026-09-21: "I make a new task, then stop it, then it
            # shows me Running outside the app"). Claude Code answers an
            # interrupt by writing "[Request interrupted by user]" as a
            # `type: user` record — so every stopped run left a user row as the
            # file's last word, and this read it as a prompt awaiting its reply
            # for the whole of STALE_TAIL_SEC. Nobody is writing anything after
            # that marker; the turn is closed the way a plain reply closes it.
            #
            # `interrupt_closes=False` is the STRICT reading — every user row,
            # marker or envelope, is a turn — for the one caller where a wrong
            # "closed" destroys a file rather than mispainting a line:
            # claude_session_move relocates transcripts that are not mid-turn,
            # and a reader who just pressed stop or typed `/model` in an
            # INTERACTIVE session is still sitting at that prompt. The scheduler
            # (`session_turn_open`) deliberately takes the default: a due
            # message for a session whose reader just pressed stop should GO,
            # not wait out STALE_TAIL_SEC.
            verdict = _turn_open_by_user_row(parts)
            if verdict is None:
                continue
            return verdict, obj
        if kind != "assistant":
            continue   # attachments, mode records, housekeeping: not the reply
        if main_only and obj.get("isSidechain"):
            continue
        message = obj.get("message")
        content = message.get("content") if isinstance(message, dict) else None
        if isinstance(content, list):
            return any(isinstance(b, dict) and b.get("type") == "tool_use"
                       for b in content), obj
        return False, obj   # a plain-text assistant reply is a turn that ended
    return False, None


def _is_api_error_row(row: dict) -> bool:
    """Claude Code's own record of an API FAILURE (no network, a 429, a spent
    usage limit): a `type: assistant` row marked `isApiErrorMessage: true`.
    `is True`, not truthiness — ordinary replies carry `false` (agent.py
    `_is_api_error_row`, the same test; agent.py is not importable here)."""
    return row.get("isApiErrorMessage") is True


def _assistant_text(row: dict) -> str:
    message = row.get("message")
    content = message.get("content") if isinstance(message, dict) else None
    if isinstance(content, str):
        return content.strip()
    if not isinstance(content, list):
        return ""
    return "\n".join(str(b.get("text") or "") for b in content
                     if isinstance(b, dict) and b.get("type") == "text").strip()


# How far back `session_last_turn` may read to find the turn a send opened:
# the tail doubles from TAIL_BYTES until it reaches a row older than the send,
# and past this the turn is too long ago to tell apart from later ones.
TURN_SCAN_MAX_BYTES = 4 * 1024 * 1024
# A closing record's stop reason that is NOT a failure (`turn_duration`'s
# `stop_reason`, which fused's own Copilot/Codex/Gemini hosts stamp).
_CLEAN_STOPS = frozenset(("", "end_turn", "cancelled"))


def _rows_since(path: str, since: float) -> list[dict] | None:
    """Every parsed row of `path` from one older than `since` on — read
    backwards in a doubling tail until the chunk reaches back past `since` (or
    is the whole file). None when it cannot reach that far within
    TURN_SCAN_MAX_BYTES, or the file cannot be read. An unparsable line is
    kept in place as `_UNPARSABLE` (`_parse_lines`)."""
    want = TAIL_BYTES
    while True:
        try:
            with open(path, "rb") as f:
                f.seek(0, os.SEEK_END)
                size = f.tell()
                f.seek(max(0, size - want))
                chunk = f.read().decode("utf-8", "replace")
        except OSError:
            return None
        lines = [ln for ln in chunk.split("\n") if ln.strip()]
        whole = size <= want
        if not whole and lines:
            lines = lines[1:]  # partial first line from the mid-file seek
        rows = _parse_lines(lines)
        reached = whole
        for obj in rows:
            ts = parse_ts(obj.get("timestamp"))
            if ts is not None:
                reached = reached or ts.timestamp() < since
                break
        if reached:
            return rows
        if want >= TURN_SCAN_MAX_BYTES:
            return None
        want = min(want * 2, TURN_SCAN_MAX_BYTES)


def _opens_a_turn(obj: dict) -> bool:
    """A row that STARTS a turn: a main-thread user prompt (typed words, or the
    harness's task-notification wake) — not a tool_result fed back, not the
    interrupt marker, not a CLI envelope, not meta or sidechain."""
    if obj.get("type") != "user" or obj.get("isMeta") or obj.get("isSidechain"):
        return False
    message = obj.get("message")
    content = message.get("content") if isinstance(message, dict) else None
    if isinstance(content, list) and any(
            isinstance(b, dict) and b.get("type") == "tool_result" for b in content):
        return False
    return _turn_open_by_user_row(_user_parts(obj)) is True


def session_last_turn(session_id: str, projects_dir: str | None = None, *,
                      since: float | None = None) -> dict | None:
    """How a turn in this session's transcript stands — `{"state", "at",
    "error", "closed"}`, or None when the transcript cannot say (missing,
    unreadable, no message, a row with no timestamp).

    WHICH turn: with `since` (a send's unix time), the FIRST turn opened at or
    after it — from its prompt up to the next turn's prompt, so a later turn
    (the user's next message, a background job's wake) can never answer for
    it; None when no prompt at or after `since` is found, or the file cannot
    be read back that far (`TURN_SCAN_MAX_BYTES`). Without `since`, the last
    turn in the tail.

    `state` is `open` (a turn in flight: a prompt or tool_result awaiting its
    reply, a `tool_use`, a half-written line), `ok` (a reply that finished),
    `cancelled` (the CLI's interrupt marker is the last word) or `failed` (the
    last word is Claude Code's API-error row, or a closing record whose
    `stop_reason` is not a clean one — a Copilot/Gemini refusal or max_tokens
    after a streamed reply; `error` carries why). `at` is the deciding row's
    timestamp (unix seconds) — the file's mtime for a half-written line.
    Sidechain rows never decide (`main_only`).

    `closed` says the transcript ITSELF proves the turn over: a later turn
    began, or a `turn_duration` record follows the deciding row. A plain
    reply without it may be an intermediate block (a text row written before
    its `tool_use`), so `ok` with `closed` False is the caller's to confirm.

    NO staleness ceiling, unlike `transcript_turn_open`: this is asked AFTER
    the scheduler lost track of a run (`schedule._close_unwatched`) — "did the
    turn end, and how" — and the answer in the file does not go stale.
    """
    path = transcript_path(session_id, projects_dir)
    if not path:
        return None
    try:
        if since is None:
            lines = _tail_lines(path)
            if lines is None:
                return None
            turn, bounded = _parse_lines(lines), False
        else:
            rows = _rows_since(path, since)
            if rows is None:
                return None
            start = next((n for n, obj in enumerate(rows) if _opens_a_turn(obj)
                          and (parse_ts(obj.get("timestamp")) or _EPOCH).timestamp()
                          >= since), None)
            if start is None:
                return None
            end = next((n for n in range(start + 1, len(rows))
                        if _opens_a_turn(rows[n])), None)
            bounded = end is not None
            turn = rows[start:end]
        is_open, row = _last_turn_of(turn, main_only=True)
        if row is None:
            if not is_open:
                return None
            return {"state": "open", "at": os.path.getmtime(path), "error": "",
                    "closed": bounded}
        ts = parse_ts(row.get("timestamp"))
        if ts is None:
            return None
        at = ts.timestamp()
        if is_open:
            return {"state": "open", "at": at, "error": "", "closed": bounded}
        if row.get("type") == "user":
            # `_turn_open_by_user_row` closes a user row only for the marker.
            return {"state": "cancelled", "at": at, "error": "", "closed": True}
        if _is_api_error_row(row):
            text = _assistant_text(row) or "API error"
            return {"state": "failed", "at": at, "error": text[:500],
                    "closed": True}
        after = turn[next(n for n, obj in enumerate(turn) if obj is row) + 1:]
        ending = next((obj for obj in after if obj.get("type") == "system"
                       and obj.get("subtype") == "turn_duration"), None)
        stop = str((ending or {}).get("stop_reason") or "")
        if stop not in _CLEAN_STOPS:
            return {"state": "failed", "at": at,
                    "error": f"the turn stopped early ({stop})"[:500],
                    "closed": True}
        return {"state": "ok", "at": at, "error": "",
                "closed": bounded or ending is not None}
    except Exception:  # noqa: BLE001 — an unreadable transcript is no evidence
        return None


def transcript_path(session_id: str, projects_dir: str | None = None) -> str:
    """Where a session id's transcript lives, or "" if there is not one.

    A session's transcript is `<projects>/<encoded cwd>/<session id>.jsonl`, and
    the caller that needs this (the scheduler) knows the id and not the cwd — the
    encoded directory is derived from a working directory it was never told. So
    the id is globbed for across every project bucket. The id is used as a glob
    PATTERN, so a caller passing something with a `*` or a `/` in it could reach
    outside the tree; ids are uuids, and anything that is not one is refused here
    rather than trusted to be harmless.

    ACROSS EVERY BACKEND'S ROOT (docs/COPILOT_BACKEND.md D3): a Copilot session's
    transcript sits under fused's own root, same bucket layout. With
    `projects_dir` given, that ONE root is searched — the callers that pass one
    (tests, `tasks_watch._read_live_transcripts`) are naming the root they mean,
    and `tasks_watch` walks the list itself. Within a root, the first sorted
    match that holds a conversation wins, else the first sorted match.
    """
    if not session_id or not isinstance(session_id, str):
        return ""
    if not all(ch.isalnum() or ch in "-_" for ch in session_id):
        return ""
    search = ([projects_dir] if projects_dir
              else [root for _b, root in roots.projects_roots(PROJECTS_DIR)])
    for root in search:
        matches = sorted(glob.glob(os.path.join(root, "*", session_id + ".jsonl")))
        if matches:
            # Two buckets can hold one id: EnterWorktree moved the conversation
            # and the CLI's exit bookkeeping re-created the original path with
            # no conversation in it (`holds_conversation`). Prefer the one with
            # a conversation; else the first in sorted order.
            return next((p for p in matches if holds_conversation(p)), matches[0])
    return ""


def session_activity(session_id: str, now: float,
                     projects_dir: str | None = None) -> float:
    """WHEN this session's transcript was last really active, as a unix
    timestamp — 0.0 when there is nothing to read.

    `session_running`'s other half, and deliberately a second entry point rather
    than a widened return: the callers that ask "is it running" outnumber the
    ones that ask "how fresh is it", and every one of them is already written
    against a bool. The freshness is what a caller holding a RECORDED verdict
    needs — it can then ask whether the tail is that verdict's own closing echo
    (`VERDICT_ECHO_SEC`) rather than a turn still in flight.

    Same failure direction as everything else here: a file that cannot be read
    answers 0.0, which is older than any verdict and therefore never keeps a
    message waiting.
    """
    path = transcript_path(session_id, projects_dir)
    if not path:
        return 0.0
    try:
        _running, last = transcript_running(path, now)
    except Exception:  # noqa: BLE001 — never stop a send over an unreadable file
        return 0.0
    return last


def session_running(session_id: str, now: float,
                    projects_dir: str | None = None) -> bool:
    """Is SOMETHING mid-turn in this session right now — whoever started it.

    The scheduler's question, and the reason the answer had to leave the router.
    "Whoever started it" is the whole content of it: the schedule store knows
    about the sends IT has in flight and nothing at all about the user typing
    into the same conversation, and a transcript does not record which process
    is appending to it — which is exactly why it is the right thing to ask.
    """
    path = transcript_path(session_id, projects_dir)
    if not path:
        return False
    try:
        running, _last = transcript_running(path, now)
    except Exception:  # noqa: BLE001 — never stop a send over an unreadable file
        return False
    return running


def session_turn_open(session_id: str, now: float,
                      projects_dir: str | None = None) -> bool:
    """Is a turn OPEN in this session's transcript right now — asked by session
    id, answered by the last message (`transcript_turn_open`) and not by a
    window.

    `session_running`'s sharper twin, and the third entry point for the same
    reason as the second: the callers know a session id and not the encoded
    directory its transcript lives in. The scheduler asks this one where the
    45-second window and its own recorded verdict DISAGREE — a transcript that
    reads live moments after a turn it has already filed a verdict for is
    either that turn's closing echo or a new turn somebody else opened, and the
    shape of the last row is what tells them apart (`schedule._verdict_echo`).

    Same failure direction as everything else here: a transcript that cannot be
    read answers False, which leaves the question to the window rule that asked.
    """
    path = transcript_path(session_id, projects_dir)
    if not path:
        return False
    try:
        return transcript_turn_open(path, now)
    except Exception:  # noqa: BLE001 — never stop a send over an unreadable file
        return False
