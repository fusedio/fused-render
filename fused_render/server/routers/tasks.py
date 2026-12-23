"""Tasks — one row per Claude Code session, with its thread of messages.

A **task is a session**, 1:1, and a thread is the messages that entered it —
from the explorer's Claude chat, from the template chat, or from a schedule. The
thread does not care which; that is the whole point of collapsing the two stores
the app used to keep side by side (the scheduled-message list it owns, and the
session transcripts Claude Code owns, joined by one field).

The endpoints, and the split between the first three is the design constraint
this file is written around:

* ``GET /api/tasks`` — every task, newest first, each carrying its **three most
  recent** messages. This runs for every row on the page and is polled, so
  nothing in it may scale with transcript size. Transcripts are append-only, so
  the scan below reads each file **once** and thereafter only the bytes that
  were appended since — a multi-MB transcript is never re-read. One field on the
  row is deliberately NOT read from that window: `next_run` (with the entry it
  names) is `min(at)` over every pending entry, because the Board orders Upcoming
  by it and three messages cannot answer it. See `_next_run`.
* ``GET /api/tasks/pulse`` — the same task states reduced to the four fields the
  global sidebar needs. It deliberately carries no titles, paths, descriptions,
  or message bodies; Home should not download the Tasks page just to draw its
  status dot and unread count.
* ``GET /api/tasks/{key}/messages`` — one task's FULL thread. This is the
  "Show more" click: a whole-transcript parse, which is affordable exactly
  because it happens for one task at a time and never for a listing.
* ``GET /api/tasks/scheduled?from&to`` — every SCHEDULED message in a window,
  for the calendar. Separate from the listing rather than a window parameter on
  it, because the listing's three-message tail is right for an accordion and
  wrong for a time axis, and one field cannot mean both.
* ``POST /api/tasks/read`` — mark one message read, or (``all: true``) every
  message in one task, in one request and one store write.
* ``POST /api/tasks/seen`` — replace the sidebar's "seen it finished" map
  (`tasks_store.set_seen_done`); the pulse carries it back as ``seen``. Moved off
  localStorage by D1386 (the desktop app's port walk is a new origin, and so
  empty storage, per launch). See `api_tasks_seen`.
* ``POST /api/tasks/archive`` — file one task away. ONE gesture with two halves
  (cancel the work, archive the session), which is why it is a verb here rather
  than a triage write the client composes. See the archiving section at the end.
* ``POST /api/tasks/favourite`` — star or unstar one task (the rail card's star),
  and say whether its card is open; at most one favourite is open at a time
  (a star opens its card and closes the other).
  See `api_task_favourite`.
* ``POST /api/tasks/unarchive`` — take that filing back, and nothing else: the
  work archiving cancelled stays cancelled, no run starts, and the task lands in
  whatever lane it DERIVES into rather than one a caller names. Same section.
* ``POST /api/tasks/delete`` — take the ROW away for good: cancel the pending
  work exactly as archive does, then tombstone the key so no listing shows it.
  The transcript is not touched (D306) and new activity in the conversation
  revives the row rather than running invisibly. Same section.
* ``POST /api/tasks/erase`` — the same, and then the SESSION itself: the
  transcript, its subagent sidecars, and every record this app keeps about it.
  Nothing survives to revive, which is the whole difference from delete (D307).
  Same section.

**Drafts ride on this listing** (fused_render/drafts.py, routers/drafts.py).
Two joins, no new list endpoint: every session row gains `draft` — the one-line
preview of whatever is sitting unsent in that conversation's composer, or None
— and every TASK draft is emitted as a row of its own (`kind:"draft"`,
`state:"draft"`, key `draft:<id>`, no number). Both travel down
`/api/tasks/changes` like any other change to a row, which is what makes the
`✎ Draft` chip appear and a new draft land in Upcoming without a reload. Both
are absent from the pulse, deliberately — see `api_tasks_pulse`.

A task draft that names a `session_id` is the exception to all of that: it is
the next message of a conversation that already has a row and a number, so it
is NOT A ROW AT ALL. No draft row is emitted for it and no number is minted
(`_draft_rows`, `_draft_numbers`); the session's own row stands exactly as it
always did — same title, same lane, same number, same click into the chat — and
merely gains two fields: `bound_draft`, the form's id, and `draft`, its preview,
so the row wears the red `✎ Draft` chip like any other unsent words
(`_bound_chips`). Nothing is hidden anywhere, which is the point: a stand-in row
was a second thing to read, it took the conversation off the Cards wall (a wall
of transcripts, which a form has none of), and it made one session row open a
modal where every other opens the chat (bugbot, PR #1126; Akshil, 2026-09-12).
The way back into the form is the composer's Schedule hop, which reopens the
draft already bound to that session instead of minting another.

**What a message is.** A user prompt in the transcript, or a scheduled entry.
Those two overlap: a scheduled message that fired IS a prompt in the transcript
(`_send` hands `entry["message"]` over verbatim), so listing both would show it
twice. The full thread therefore JOINS them on the message body, nearest in
time, and the listing — which cannot afford to look at every prompt — counts the
same thing arithmetically: the transcript's prompts, plus the scheduled entries
that never reached a transcript at all (pending, missed, cancelled). Message ids
follow from that count and nothing else: the Nth message in time order is MSG-N
(`tasks_store.message_ids`), so nothing has to be stored and nothing can drift.

**When a task stops being one.** A task with no session whose every scheduled
message has reached a terminal state that never ran — cancelled, skipped, missed
— is not a task any more and is not listed anywhere (`_is_task`). Deleting a
message that never ran leaves no session, no transcript and no history, so there
is nothing for a row to be about; leaving one behind meant an empty shell sitting
in Archive forever. A task that HAS run keeps its row whatever happens to its
entries, because it has a transcript and this app does not destroy transcripts
(D306) — Archive is the honest resting place for that one. This is decided in
`_collect`, which every endpoint below reads, so the listing, the board and the
calendar agree by construction rather than each learning the rule; it is not a
filter, and the default filters are unchanged.

**A task key** is the session id, or `pending:<entry-id>` for a message that
names no session at all and so has none to be filed under yet (§5). A message
that DOES name one — a re-send, a message scheduled out of an open chat — is
that session's task from the moment it is created, even before it runs; see
`_entry_session`. The number a pending row is showing follows it onto the
session id at the first run — see `tasks_store.rekey` — so the row the user has
been watching does not silently renumber the moment it finally runs.

Every field degrades rather than fails. An unreadable transcript, a truncated
line, a session whose cwd is gone, a store that is not there yet — each costs
that one task, or that one fact about it, and never the listing. That is the
posture of every module this one reads from (claude_sessions.py,
claude_artifacts.py, schedule.py) and it is the posture here.

Reads are unguarded, like every other read endpoint. The one write marks a
message read (or a whole task's worth of them, which is the same write with a
wider object) — the same weight of change as `POST /api/claude-sessions/triage`
next door, which carries no guard either: it moves a badge, it does not run
code.
"""
import asyncio
import contextlib
import gzip
import hashlib
import heapq
import json
import logging
import math
import os
import posixpath
import re
import shlex
import shutil
import threading
import time
import uuid
from datetime import datetime, timezone
from typing import Any
from urllib.parse import unquote, urlencode

from fastapi import APIRouter, Body, Depends, Header, HTTPException, Query, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool

from fused_render import _platform
from fused_render._platform import is_within
from fused_render import netlog
from fused_render import (
    app_listing,
    claude_remote,
    current_apps,
    drafts,
    pr_status,
    project_queue,
    queue_manager,
    schedule,
    session_cap,
    session_liveness,
    skill_plugin,
    tasks_index,
    tasks_search,
    tasks_store,
    tasks_watch,
)
from fused_render._view_url_codec import canonical_fs_path
from fused_render.agent_backends import registry as agent_registry
from fused_render.agent_backends import roots as agent_roots
from fused_render.server.common import _error, _require_fused, ws_origin_ok
from fused_render.server.routers import claude_sessions as sessions
from fused_render.server.routers import schedule as schedule_api
from fused_render.shell import browser_profiles, browser_sites
from fused_render.shell import prefs as shell_prefs


def _ensure_duties() -> None:
    """FastAPI dependency, attached to every route below — the one place
    that brings up everything a `/api/tasks*` request needs to be CORRECT
    but `lean` skips as a startup hook (create_app's rule: skip only
    BACKGROUND/WARM-UP work).

    Ensures THIS process's machine-duties waiter thread is running (B2 —
    scheduler + project-queue resume), lazily, on the first request reaching
    it. `serve` already starts that waiter from `_startup_queue_manager`, so
    here it is normally a no-op repeat of a thread this process already
    has — one lock-guarded `is_alive()` check, nothing else.
    `queue_manager.ensure_duties_waiter()` itself never blocks: it only
    starts (or confirms it already started) a dedicated daemon thread that
    does the actual, potentially long, lease-acquire wait, so calling this
    on every request's handling thread is cheap and never holds the request
    up. `open` (lean) runs no startup hooks at all, so this is the only
    place it ever starts that thread — which is what lets a lean process end
    up with a waiter parked and ready to take over the moment a `serve` that
    was holding the lease exits, with no separate retry/polling mechanism of
    its own.

    Also starts the Tasks page's change watcher (B3 — `tasks_watch.start()`,
    otherwise only run from `_startup_tasks_watch`): read-only and safe to
    run in every process at once, unlike the waiter above, so this is a
    plain idempotent start rather than anything gated. Without it `lean`'s
    `/api/tasks/changes` had nothing to `wait()` on and always blocked the
    full 25s with nothing to report — and `generation()`/`live_from_registry`
    and every other route above read from the same registry this primes."""
    queue_manager.ensure_duties_waiter()
    tasks_watch.start()


router = APIRouter(dependencies=[Depends(_ensure_duties)])

logger = logging.getLogger(__name__)

# A task's status, decided HERE and read by every view. `upcoming` and `blocked`
# are the two triage does not have a word for — a session cannot be "not yet",
# and the Inbox's three columns have no place to put a run that stopped — which
# is why the union below is not symmetric.
#
# `blocked` is a STATUS and not only the `failed` boolean beside it, because a
# run that broke is not a kind of done. It used to be exactly that: `done` with
# a flag, so every view had to remember to read the flag and paint it, and any
# view that did not simply lost the news. One decision, made once, on the
# server.
#
# THE LANE IS CALLED `blocked` AND NOT `failed` (Akshil, 2026-09-03: "failed
# status could be renamed as blocked … for fail retry, for block a reason"). The
# word names what the reader has to do about it rather than what happened: a run
# that broke and a run parked on a card nobody answered are the same fact from
# the outside — this task is not moving until a person does something — and one
# lane holding both is what stops a parked run being read as work in flight. The
# `failed` boolean is untouched and still says which of the two it was; it is
# what paints the ring red and what `blocked_reason` reports as "failed".
#
# `needs_attention` is the one status above In Progress: the run IS in flight,
# and it is in flight in the one way that will never end on its own. It is a
# status rather than a flag for the same reason `blocked` is — a view that has
# to remember to read a flag is a view that will one day not, and this is the
# fact the whole feature exists to carry.
#
# `queued` is a STATUS and not a flag beside `upcoming`, for the reason `blocked`
# gives and one more of its own. The reason it shares: a lane the reader has to
# assemble from a boolean is a lane some view will one day forget to assemble,
# and this one has three surfaces (List chip, Board lane, chat bubble) that must
# agree about one task. The reason that is its own: a queued task is NOT upcoming
# — its message is due, it would be running this second, and the only thing
# between it and a process is another task holding the same folder
# (`project_queue`). "Upcoming" is a promise about the clock; this is a fact
# about the machine, and merging them would put work that is late into a lane
# the reader scans for work that is early. It sits between `upcoming` and
# `in_progress` because that is where it sits in time: asked for, not yet
# running. It only ever appears with the project queue flag on
# (`project_queue.enabled`); with the flag off nothing derives it.
STATUSES = ("upcoming", "queued", "in_progress", "needs_attention", "blocked",
            "done", "archived")

# There was a `LIVE_STATUSES` here, read by a swap that hid a session's row
# behind the task draft bound to it and narrowed to the settled statuses so a
# run in flight could never vanish. The swap is gone (bugbot, PR #1126): this
# listing hides nothing, the row says `bound_draft` instead, and there is no
# pair left for any view to fold together.

# What `blocked_reason` may say: "permission", "question", "failed",
# "usage_limit", or "" — the answer for every task that is neither blocked nor
# waiting on anybody, most of them.

# The ONE triage word this router still reads. `archived` is a FILING state —
# the user put the task away — and filing is the only decision about a task that
# is the user's to make. `in_progress` and `done` were read here too and are
# not any more: a task's status is now derived from what its messages did (see
# `_status`), and In Progress in particular is Claude's output rather than a
# lane a person may drop a card into. A recorded `in_progress` (the sessions
# Inbox's `autoFlow` writes one for every session it sees running, and cannot
# take it back once its page closes) is therefore ignored rather than reaped —
# which is the same outcome the reaping machinery was built to reach, without
# the machinery.
_FILED = "archived"

# How many messages a listing row carries. The accordion shows three and offers
# "Show more"; the fourth costs another row of tail to keep in memory for every
# session on the machine.
_LISTING_MESSAGES = 3

# How much of a prompt the listing keeps per message. Long enough to read a
# scheduled message whole (they are one-liners), short enough that keeping three
# per session for a few thousand sessions is megabytes, not gigabytes. The full
# thread endpoint does not truncate.
_BODY_MAX = 2000

# How much of the NEWEST message a listing row carries as its `last_message` —
# one line of it, and this many characters of that line. A card's title row is
# one clamped line wide, so anything past it is bytes on every poll for text no
# surface can show.
_LAST_MESSAGE_MAX = 200

# Scheduled states whose body was actually handed to a session, and therefore
# appears in the transcript as a prompt. Everything else (pending, missed,
# cancelled, error) never reached one, so it is a message the thread has to
# supply itself.
_IN_TRANSCRIPT = (schedule.SENT, schedule.SENDING)

# ------------------------------------------------- one pass's view of the disk
#
# A LISTING PASS ASKED THE DISK THE SAME QUESTIONS OVER AND OVER (D1610,
# measured on a 1,700-task history): each transcript stat'ed five times (`head`
# for each of `_collect`'s three drops and for `_place`, then `_scan`, then
# `_live`), `realpath` of the same ~300 cwds once per task per drop, `exists`
# and `isdir` of the same targets once per row — 59,000 system calls for one
# warm rebuild. Every one of them drops the GIL, and on a busy server each
# reacquire queues behind whichever thread took it, which is how a build that
# is 0.25 s alone read 2 to 5 s in the logs, once a second, for hours.
#
# So one pass asks each question ONCE. `_disk_memo()` opens a scope on the
# calling thread (`_collect` and `_build_task_rows` do); the helpers below
# answer from it, and outside a scope each is the plain call it replaces. A
# scope is one moment's view of the disk and ends with the pass, so nothing
# here outlives a build: the next one asks again. Thread-local because the
# changes path and the page-side endpoints run `_collect` on their own threads.
_PASS = threading.local()
_ABSENT = object()


class _DiskMemo:
    __slots__ = ("stat", "fs", "cwd", "canvas", "entry", "real")

    def __init__(self):
        self.stat: dict[str, tuple[int, float] | None] = {}
        self.fs: dict[tuple[str, str], bool] = {}
        self.cwd: dict[tuple[str, str | None], bool] = {}
        self.canvas: dict[str, dict | None] = {}
        self.entry: dict[str, str] = {}
        self.real: dict[str, str] = {}


@contextlib.contextmanager
def _disk_memo():
    """One pass's disk memo, on this thread. Nested scopes share the outer
    one, so `_build_task_rows` and the `_collect` inside it are one view."""
    if getattr(_PASS, "memo", None) is not None:
        yield
        return
    _PASS.memo = _DiskMemo()
    try:
        yield
    finally:
        _PASS.memo = None


def _transcript_stat(path: str) -> tuple[int, float] | None:
    """`(size, mtime)` of a transcript, None for one that cannot be stat'ed —
    asked once per pass."""
    memo = getattr(_PASS, "memo", None)
    if memo is not None:
        hit = memo.stat.get(path, _ABSENT)
        if hit is not _ABSENT:
            return hit
    try:
        st = os.stat(path)
        found = (st.st_size, st.st_mtime)
    except OSError:
        found = None
    if memo is not None:
        memo.stat[path] = found
    return found


def _head(path: str) -> tuple:
    """`tasks_store.head(path)`, off the pass's one stat of the file. A file
    that cannot be stat'ed answers what `head` itself answers for it."""
    memo = getattr(_PASS, "memo", None)
    if memo is None:
        return tasks_store.head(path)
    found = _transcript_stat(path)
    if found is None:
        return None, None, "", "", None
    return tasks_store.head(path, found[0])


def _fs(kind: str, path: str) -> bool:
    """`os.path.exists` / `isdir` / `isfile` of `path`, asked once per pass."""
    ask = _FS_ASKS[kind]
    memo = getattr(_PASS, "memo", None)
    if memo is None:
        return ask(path)
    key = (kind, path)
    hit = memo.fs.get(key)
    if hit is None:
        hit = memo.fs[key] = bool(ask(path))
    return hit


_FS_ASKS = {"exists": os.path.exists, "isdir": os.path.isdir,
            "isfile": os.path.isfile}


def _realpath(path: str) -> str:
    """`os.path.realpath(path)`, resolved once per pass: it is an `lstat` per
    path segment, and the drops and the canvas door all resolve the same few
    hundred folders and the same three roots."""
    memo = getattr(_PASS, "memo", None)
    if memo is None:
        return os.path.realpath(path)
    hit = memo.real.get(path)
    if hit is None:
        hit = memo.real[path] = os.path.realpath(path)
    return hit


def _cwd_fact(kind: str, cwd: str | None, test) -> bool:
    """`test(cwd)` — one of `_collect`'s "whose folder is this" drops — asked
    once per cwd per pass: a machine's tasks sit in a few hundred folders, and
    each test resolves the cwd and its own root through `realpath`."""
    memo = getattr(_PASS, "memo", None)
    if memo is None:
        return bool(test(cwd))
    key = (kind, cwd)
    hit = memo.cwd.get(key)
    if hit is None:
        hit = memo.cwd[key] = bool(test(cwd))
    return hit


# path -> incremental scan record. See `_scan`.
_SCAN: dict[str, dict] = {}
# Held for the instant a record is put into `_SCAN` by `_scan` or swapped in
# by `_reindex`, never across a read. Taken inside the build lock, never
# around it.
_SCAN_LOCK = threading.Lock()
# path -> (size, [every prompt]). The expensive parse, kept only for the handful
# of threads a user actually opens.
_FULL: dict[str, tuple[int, list[dict]]] = {}
_FULL_MAX = 64


# (window, what the window contains) -> the built items. See
# `api_tasks_scheduled` for why the key is shaped the way it is.
_WINDOW: dict[tuple, list] = {}
_WINDOW_MAX = 16


def reset_cache() -> None:
    """Forget every cached transcript read. For tests, and for any caller that
    wants the next listing to re-read from disk unconditionally."""
    global _snapshot, _builder_on, _builder_thread, _HOLDS_COLLECT, _SEARCH_KEYS
    global _reindex_thread
    _HOLDS_COLLECT = None
    _SEARCH_KEYS = None
    # The re-derivation of adopted facts first: it writes `_SCAN` and the head
    # cache, which the lines below clear.
    _reindex_stop.set()
    reindexer, _reindex_thread = _reindex_thread, None
    if reindexer is not None and reindexer.is_alive():
        reindexer.join(5)
    _SCAN.clear()
    _FULL.clear()
    _WINDOW.clear()
    _RETIRED_MEMO.clear()
    _error_tail_cache.clear()
    _resay_cache.clear()
    _reset_recaps()
    with _GZ_LOCK:
        _GZ_CACHE.clear()
    tasks_index.forget()
    tasks_search.reset()
    # The builder loop ends on the flag, but it is parked in `tasks_watch.wait`
    # — so bump the watcher to wake it, and JOIN it before the snapshot is
    # nulled and the watcher reset: a build still in flight would otherwise
    # publish (and write the stores) into the state this reset makes way for.
    with _SNAP_COND:
        _builder_on = False
        thread, _builder_thread = _builder_thread, None
        _SNAP_COND.notify_all()
    if thread is not None and thread.is_alive():
        tasks_watch.notify()
        thread.join(5)
    with _SNAP_COND:
        _snapshot = None
    tasks_store.reset_cache()
    tasks_watch.reset()


# --------------------------------------------------------------- transcripts


def _prompt(obj) -> dict | None:
    """One transcript record as a chat message, or None if it isn't one.

    Three kinds of `type: user` record are not things a human said. `isMeta`
    records are Claude Code's own caveats. Tool-result-only content has no words
    in it at all. And a whole class is written on the user's BEHALF — a finished
    subagent reporting back, a slash command's envelope, the stdout it captured —
    which on a real machine were a third of every "message" in the store (889
    task-notifications in 2519 records), enough to make a thread mostly
    machinery.

    That last class used to be a local list of leading tags and a blanket drop,
    and the drop was half wrong. `<live-app-state>` and `<pane-shot>` are not
    machinery-only: they are blocks the fused-render Claude page PREPENDS to what
    the user typed, so dropping the record threw the human's words away with
    them — 43 rows in one real store reported no messages at all, and 33 of them
    were this. `tasks_store` now owns the policy and splits the two cases (see
    its tag lists for the corpus counts); this asks it both questions, because
    they are different questions: is the record machinery WHOLE, and if not, what
    is left once the prefixes come off.
    """
    # `isSidechain` is a subagent's brief, which the user never typed — skipped
    # by every other reader of a transcript's prompts (tasks_store.head,
    # claude_sessions, agent.py) and, until 2026-09-15, not by this one.
    if (obj.get("type") != "user" or obj.get("isMeta")
            or obj.get("isSidechain") or obj.get("isCompactSummary")):
        # `isCompactSummary` is /compact's own recap ("This session is being
        # continued from a previous conversation…"), written as a user row
        # the user never typed; it titled the row (Akshil, 2026-09-23).
        return None
    message = obj.get("message")
    if not isinstance(message, dict) or message.get("role") != "user":
        return None
    text = tasks_store.first_text(message.get("content")).strip()
    if not text or tasks_store.is_machinery(text):
        return None
    # The CLI's stop marker is a user row too, and not one the reader typed.
    # Refused here so it is neither a message, a count, nor — with
    # the row's hover caption (Akshil, 2026-09-19).
    if tasks_store.is_interrupt_mark(text):
        return None
    # The remainder can still be empty — annotations or a screenshot sent with no
    # typed words. That IS something the user did, and until 2026-09-18 this
    # dropped it, which is worse than an empty bubble by a long way: `_status`
    # derives the status FROM the messages, so a chat whose every send was
    # wordless (annotate the app, hit send, type nothing — both real sends in
    # one reported session) had no messages to derive from, vanished from this
    # page entirely, and read `done` in the chat list while its turn ran. The
    # chat list disagreed because it is a different reader that already took the
    # second step below; nothing took the third.
    #
    # `user_words` is the whole answer and it is spelled once, in `tasks_store`:
    # the typed words, else the notes the user wrote on their pins, else the
    # chat's own name for what the send carried ("pane screenshot"). "" now
    # means a record that carried nothing a reader could name at all, which is
    # still not a message.
    body = tasks_store.user_words(text)
    if not body:
        return None
    anchor = obj.get("uuid")
    return {"body": body,
            "at": tasks_store.epoch(obj.get("timestamp")),
            "anchor": anchor if isinstance(anchor, str) else ""}


def _command(obj) -> str:
    """The slash command a non-message user record carries, or "".

    Read only from records `_prompt` has just refused, which is the only place it
    can come from — the envelope IS the whole record. Its one consumer is
    `_title`: a session containing nothing but `/making-a-release` has no prose
    to be named from, and the command the user typed is a truer name than
    nothing."""
    if obj.get("type") != "user":
        return ""
    message = obj.get("message")
    if not isinstance(message, dict):
        return ""
    return tasks_store.slash_command(
        tasks_store.first_text(message.get("content")))


# An API failure — Wi-Fi off, a usage limit, a 429 — never reaches the schedule
# store: Claude Code writes it into the TRANSCRIPT as an assistant row flagged
# `isApiErrorMessage`, whose text is the whole report ("You've hit your session
# limit · resets 7:20pm"). Nothing in this module used to read an assistant row
# at all, which is exactly why a chat turn that never got an answer read `done`
# in /tasks (R2-3, R2-14): the prompt was in the file, so the message was
# in the thread, so the task had happened.
#
# Read by SUBSTRING, never by parsing. Both read paths screen a line before
# `json.loads` precisely because a transcript is mostly assistant turns and
# tool results, and widening that screen into "parse every assistant row" would
# trade this bug for the cost these endpoints exist to avoid. Two spellings of each
# hint because Claude Code writes compact JSON while a hand-written fixture
# writes `json.dumps` defaults; the alternative is de-spacing every line.
#
# A HINT IS A KEY AND WHAT FOLLOWS IT (D1610): `"type":"user"` or
# `"type": "user"` anywhere in the line, spelled as the key `"type":` followed
# by `"user"` or ` "user"`. Same test, but the three `type` hints are one pass
# over the line instead of six (`_types`) and each flag is one instead of two
# (`_key_says`). A cold listing reads five gigabytes of transcript through
# these, and the passes were most of its half minute.
_TYPE_KEY = '"type":'
_API_ERROR_KEY = '"isApiErrorMessage":'
_TRUE_VALUES = ("true", " true")
# …and the one API failure that is not a failure. Claude Code writes the plan's
# usage limit into the transcript as an ordinary `isApiErrorMessage` row whose
# text is the CLI's own sentence ("Claude usage limit reached", "You've hit your
# session limit · resets 7:20pm"), so it arrives here indistinguishable from a
# 500 — and the chat, meanwhile, has SCHEDULED a continuation for the moment the
# window reopens (PR #1107). Nothing is broken and there is nothing to retry:
# the run is waiting on a clock. Matched by substring on the same screened line,
# lowercased, for the same reason every other hint here is — see `_line_verdict`.
# "your 5-hour limit" / "weekly limit": the CLI's newer sentences ("You've hit your
# 5-hour limit · resets 9pm", "…your weekly limit…").
_LIMIT_HINTS = ("usage limit", "session limit", "your 5-hour limit", "weekly limit")
# …and the CLI's PER-MODEL sentence ("You've hit your Fable limit · resets Dec
# 17 at 8:30pm (Asia/Calcutta). Switch to another model to continue."), which
# names the model instead of the window: any "hit your <x> limit" but a rate
# limit (D1707). schedule.py and agent.py hold the same pattern, pinned equal.
_HIT_LIMIT_RE = re.compile(r"\bhit your ([\w .\-]{1,40}?)(?<!\brate) limit\b")
_ASSISTANT_VALUES = ('"assistant"', ' "assistant"')
_TEXT_VALUES = ('"text"', ' "text"')
_USER_VALUES = ('"user"', ' "user"')
# A subagent's rows — its brief AND its replies — ride the same transcript
# with `isSidechain: true`. `_prompt` refuses the brief; this screen refuses
# the reply, so a subagent's API error is never pinned on the user's own
# prompt.
_SIDECHAIN_KEY = '"isSidechain":'


def _key_says(line: str, key: str, values: tuple[str, ...]) -> bool:
    """Is `key` followed by one of `values` anywhere in this raw line?"""
    at = line.find(key)
    while at >= 0:
        at += len(key)
        if line.startswith(values, at):
            return True
        at = line.find(key, at)
    return False


def _types(line: str) -> tuple[bool, bool, bool]:
    """(user, assistant, text): does a `"type"` key anywhere in this raw line
    carry each value — one pass. A `user` ends it: nothing else is asked of
    a line that has one (`_line_verdict`), and on the tool-result rows that
    are most of a transcript's bytes it is the row's own type, 120 characters
    in."""
    assistant = text = False
    at = line.find(_TYPE_KEY)
    while at >= 0:
        at += len(_TYPE_KEY)
        if line.startswith(_USER_VALUES, at):
            return True, assistant, text
        if line.startswith(_ASSISTANT_VALUES, at):
            assistant = True
        elif line.startswith(_TEXT_VALUES, at):
            text = True
        at = line.find(_TYPE_KEY, at)
    return False, assistant, text


def _line_verdict(line: str) -> tuple[bool | None, bool]:
    """`(fate, _assistant_row(line))` for one raw transcript line, each hint
    looked for once. The two questions share every test but the last, and both
    scan paths ask both of every line.

    THE FATE is what the line says about the newest prompt's LAST answer: True
    for "it failed with an API error", False for "it was answered normally",
    None for a line that is not an assistant reply.

    False is as load-bearing as True. A turn that errored and was RETRIED — the
    Wi-Fi came back, the limit reset — has an ordinary reply after the error
    row, and reporting that turn as blocked would be the same defect pointing
    the other way. So an ordinary assistant text row clears the mark, which is
    what makes the rule "the last reply" instead of "any reply".

    `isApiErrorMessage` rides on ordinary assistant rows too, as `false`, so
    the test is the flag's VALUE and never its presence.

    A `type: user` record is refused up front whatever it quotes: the hints are
    substrings, a human can paste `"type":"assistant"` into a prompt, and
    swallowing that line here would throw away the message the user typed —
    which is the bug this reader is supposed to be fixing, not causing. An
    assistant row that quotes `"type":"user"` loses its vote by the same rule
    and the turn keeps its old reading; a missed mark costs the old answer,
    a stolen prompt costs a message.
    """
    user, assistant, text = _types(line)
    if user:
        return None, False
    if _key_says(line, _SIDECHAIN_KEY, _TRUE_VALUES):
        return None, False  # a subagent's row: not this conversation's turn
    if _key_says(line, _API_ERROR_KEY, _TRUE_VALUES):
        return True, assistant  # checked first: an error row is a text row as well
    if assistant and text:
        return False, True
    return None, assistant


def _limit_hit(line: str) -> bool:
    """Is this API-error line the plan's usage limit rather than a break?

    Asked only of a line `_line_verdict` has already called an error, so the test
    is just which KIND. See `_LIMIT_HINTS` for why it is a substring."""
    text = line.lower()
    return (any(hint in text for hint in _LIMIT_HINTS)
            or bool(_HIT_LIMIT_RE.search(text)))


def _mark_fate(prompts: list[dict], fate: bool, line: str = "") -> None:
    """Record an assistant reply's fate on the newest prompt seen SO FAR — the
    prompt it is a reply to. The mark lives on the prompt dict, which is where
    both read paths keep their state (`_SCAN`'s `tail`, `_FULL`'s list), so a
    scan that resumes from its saved offset carries the mark across polls
    instead of re-deriving it from bytes it will never read again.

    `limit` rides beside `failed` and is cleared by the same ordinary reply
    that clears it: a turn the usage limit ended and a turn the network ended
    are both failures, and only the first is one the user can do nothing about
    but wait. See `_LIMIT_HINTS` and the row's `blocked_reason`."""
    if prompts:
        prompts[-1]["failed"] = fate
        limit, resets_at = _limit_facts(line) if fate else (False, 0.0)
        prompts[-1]["limit"] = limit
        # WHEN THE WINDOW REOPENS, as the CLI wrote it on the failed row
        # (`quotaLimits.resetsAt`) — 0.0 when it did not. The chat drops a
        # limit row whose reset is behind us (agent.py
        # `_drop_resolved_errors`), and the row has to stop saying blocked at
        # the same moment (`_limit_resolved`).
        prompts[-1]["resets_at"] = resets_at


def _limit_facts(line: str) -> tuple[bool, float]:
    """(is this API-error line the plan's usage limit, the epoch its window
    reopens — 0.0 when the row does not say).

    The same test agent.py `_is_limit_turn` applies to the row the chat draws:
    the limit's own words, OR the CLI's `quotaLimits.status == "rejected"`
    riding on it (a bare "API Error: 429" with a rejected window is the limit
    too). Parsed, unlike every other line here: an API-error row is rare, and
    the reset is a number only the JSON holds."""
    words = _limit_hit(line)
    try:
        obj = json.loads(line)
    except ValueError:
        return words, 0.0
    limits = obj.get("quotaLimits") if isinstance(obj, dict) else None
    if not isinstance(limits, dict):
        return words, 0.0
    try:
        resets_at = float(limits.get("resetsAt") or 0.0)
    except (TypeError, ValueError):
        resets_at = 0.0
    return words or limits.get("status") == "rejected", resets_at


def _raw_limit_reset(prompt: dict | None) -> float:
    """When this prompt's usage-limit failure reopens, by the transcript alone
    — kept past the reset, unlike `limited` (D1717: the background job retries
    at that time) — 0.0 when it did not end on the limit or the row named no
    reset. Cleared, like `failed`, by any later reply."""
    if not prompt or not prompt.get("failed") or not prompt.get("limit"):
        return 0.0
    return float(prompt.get("resets_at") or 0.0)


def _limit_resolved(prompt: dict, now: float | None = None) -> bool:
    """Is this prompt's usage-limit failure OVER by the clock — its reset (the
    CLI's own number) behind us? The chat stops drawing the limit row at that
    moment (`_drop_resolved_errors`), so nothing on screen explains a blocked
    row any more and the row must not say blocked."""
    if not prompt.get("limit"):
        return False
    resets_at = float(prompt.get("resets_at") or 0.0)
    return 0.0 < resets_at <= (time.time() if now is None else now)


def _assistant_row(line: str) -> bool:
    """Is this raw line an assistant row of THIS conversation (any content —
    text or a bare tool call)? The second half of `_line_verdict`."""
    return _line_verdict(line)[1]


def _note_served(prompts: list[dict], rec: dict | None, line: str,
                 fate: bool | None, assistant: bool | None = None) -> None:
    """What a NON-ERROR assistant row says that its fate (`_line_verdict`) does not.

    * THE API SERVED A REQUEST, so the plan's window is open: a usage-limit
      mark on the newest prompt is cleared by ANY later assistant row — a bare
      tool call included — exactly as the chat retires the limit row
      (`_drop_resolved_errors`: "the API served the retry"). Cleared back to
      None, not False: the turn is in flight again, the same reading a prompt
      had before any reply landed (`_dead_turn` asks for exactly that).
    * WHEN — `served_at` on the scan record, the newest such row's own stamp.
      A comeback booked before it is for a chat that has since gone on
      (`_stale_comebacks`)."""
    if fate is True:
        return
    if not (_assistant_row(line) if assistant is None else assistant):
        return
    if fate is None and prompts and prompts[-1].get("limit"):
        prompts[-1]["failed"] = None
        prompts[-1]["limit"] = False
        prompts[-1]["resets_at"] = 0.0
    if rec is not None:
        at = _line_ts(line)
        if at > float(rec.get("served_at") or 0.0):
            rec["served_at"] = at


_TS_RE = re.compile(r'"timestamp"\s*:\s*"([^"]+)"')


def _line_ts(line: str) -> float:
    """A raw record's own `timestamp`, without parsing the record: Claude Code
    writes it as the record's LAST key, so it is looked for from the end."""
    at = line.rfind('"timestamp"')
    if at < 0:
        return 0.0
    match = _TS_RE.match(line, at)
    return (tasks_store.epoch(match.group(1)) or 0.0) if match else 0.0


# A GitHub PR URL as it sits in a transcript line. The trailing lookahead keeps
# `/pull/12/files` from reading as 123 and `/pull/1234567890` from matching.
_PR_URL_RE = re.compile(
    r"https://github\.com/([\w.-]+/[\w.-]+?)/pull/(\d{1,7})(?!\d)")
_PRS_PER_SCAN = 50


_GH_PR_IDS_CAP = 200


def _add_prs(rec: dict, text: str) -> None:
    """Append every PR URL in `text` to the scan's `prs`, first-seen order,
    deduped case-insensitively (the first spelling is displayed)."""
    prs = rec.setdefault("prs", [])
    # A raw JSON line escapes its slashes in some writers (`https:\/\/...`).
    for repo, number in _PR_URL_RE.findall(text.replace("\\/", "/")):
        if len(prs) >= _PRS_PER_SCAN:
            return
        key = f"{repo.lower()}#{int(number)}"
        if any(f"{p['repo'].lower()}#{p['number']}" == key for p in prs):
            continue
        prs.append({"repo": repo, "number": int(number),
                    "url": f"https://github.com/{repo}/pull/{int(number)}"})


def _result_text(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(b.get("text", "") for b in content
                         if isinstance(b, dict) and isinstance(b.get("text"), str))
    return ""


def _note_prs(rec: dict, line: str) -> None:
    """Attach PRs from the few places that mean "this session's PR": plain chat
    text (assistant text blocks, the user's own message) and the result of a
    Bash `gh pr ...` command (plus a URL in that command). Never file reads,
    other tools' inputs, thinking, meta/attachment lines or subagent chatter."""
    try:
        obj = json.loads(line)
    except ValueError:
        return
    if not isinstance(obj, dict) or obj.get("isSidechain") or obj.get("isMeta"):
        return
    kind = obj.get("type")
    if kind not in ("assistant", "user"):
        return
    message = obj.get("message")
    content = message.get("content") if isinstance(message, dict) else None
    if isinstance(content, str):
        if kind == "user":
            _add_prs(rec, content)
        return
    if not isinstance(content, list):
        return
    ids = rec.setdefault("gh_pr_tool_ids", [])
    for block in content:
        if not isinstance(block, dict):
            continue
        btype = block.get("type")
        if btype == "text" and isinstance(block.get("text"), str):
            _add_prs(rec, block["text"])
        elif kind == "assistant" and btype == "tool_use":
            inp = block.get("input")
            cmd = inp.get("command") if isinstance(inp, dict) else None
            if block.get("name") == "Bash" and isinstance(cmd, str) \
                    and "gh pr " in cmd:
                if isinstance(block.get("id"), str):
                    ids.append(block["id"])
                    del ids[:-_GH_PR_IDS_CAP]
                _add_prs(rec, cmd)
        elif kind == "user" and btype == "tool_result" \
                and block.get("tool_use_id") in ids:
            _add_prs(rec, _result_text(block.get("content")))


_WORKTREES_PER_SCAN = 20
# Forward slashes on every platform: `_add_worktree` normalizes the path to them
# before comparing, so an `os.sep` here recorded nothing on Windows.
_MANAGED_WT = "/.claude/worktrees/"
_DRIVE_RE = re.compile(r"^[A-Za-z]:[\\/]")


def _add_worktree(rec: dict, path: str, cwd: str = "") -> None:
    """Record `path` as a worktree this session made — only when it sits directly
    under a `.claude/worktrees/` folder, the one place the app (and the CLI's
    EnterWorktree) ever makes them, so a stray path can never become a removal
    target. Relative paths resolve against the line's cwd. Deduped, capped."""
    if not path:
        return
    if not (os.path.isabs(path) or _DRIVE_RE.match(path)):
        if not cwd:
            return
        path = os.path.join(cwd, path)
    path = posixpath.normpath(path.replace("\\", "/"))
    head, _, name = path.rpartition("/")
    if not name or not (head + "/").endswith(_MANAGED_WT):
        return
    paths = rec.setdefault("worktrees", [])
    if path not in paths and len(paths) < _WORKTREES_PER_SCAN:
        paths.append(path)


_WT_ADD_RE = re.compile(r"\bgit\b([^|;&\n]*?)\bworktree\s+add\s+([^|;&\n]+)")
#: `git worktree add` flags that take a value of their own.
_WT_VALUE_FLAGS = frozenset({"-b", "-B", "--reason"})
_LEADING_CD_RE = re.compile(r"^\s*cd\s+(\S+)\s*(?:&&|;)\s*")
_CD_ANYWHERE_RE = re.compile(r"(?:^|[\s;&|(])cd\s")
_UNRESOLVABLE = ("$", "`", "~", "(")


def _resolve_dir(base: str, d: str) -> str | None:
    """`d` resolved against `base`; None when it names something a transcript line
    cannot settle (a variable, a substitution, a home shortcut) or has no base."""
    if not d or any(ch in d for ch in _UNRESOLVABLE):
        return None
    if os.path.isabs(d) or _DRIVE_RE.match(d):
        return d
    return os.path.join(base, d) if base else None


def _worktree_adds(cmd: str, cwd: str):
    """`(path word, directory it is relative to)` for each `git worktree add` in
    one Bash command, honouring a leading `cd <dir> &&` and `git -C <dir>`. Where
    the shape is ambiguous (a later `cd`, a variable in a directory,
    `--git-dir`) a RELATIVE path comes back with no base and so is not recorded:
    a wrong guess is a wrong removal target. Absolute paths always come through."""
    base: str | None = cwd or None
    rest = cmd
    while True:
        m = _LEADING_CD_RE.match(rest)
        if not m:
            break
        try:
            word = shlex.split(m.group(1))[0]
        except (ValueError, IndexError):
            word = ""
        base = _resolve_dir(base or "", word)
        rest = rest[m.end():]
    ambiguous = base is None or bool(_CD_ANYWHERE_RE.search(rest))
    for before, found in _WT_ADD_RE.findall(rest):
        try:
            pre = shlex.split(before)
            words = shlex.split(found)
        except ValueError:
            continue
        where = None if ambiguous else base
        i = 0
        while i < len(pre):
            if pre[i] == "-C" and i + 1 < len(pre):
                where = _resolve_dir(where or "", pre[i + 1])
                i += 2
                continue
            if pre[i].startswith(("--git-dir", "--work-tree")):
                where = None
            i += 1
        skip = False
        for word in words:
            if skip:
                skip = False
            elif word in _WT_VALUE_FLAGS:
                skip = True
            elif not word.startswith("-"):
                if not any(ch in word for ch in _UNRESOLVABLE):
                    yield word, where or ""
                break


_WT_TAG_RE = re.compile(r"<worktreePath>([^<]+)</worktreePath>")


def _strings(node, depth: int = 0):
    """Every string value in a decoded JSON object (bounded depth)."""
    if isinstance(node, str):
        yield node
    elif depth < 8 and isinstance(node, dict):
        for v in node.values():
            yield from _strings(v, depth + 1)
    elif depth < 8 and isinstance(node, list):
        for v in node:
            yield from _strings(v, depth + 1)


def _note_worktrees(rec: dict, line: str) -> None:
    """Attach the worktrees this session made, from the three places that say so:
    the result of the CLI's EnterWorktree tool (`toolUseResult.worktreePath`), a
    Bash `git worktree add <path>` command, and the `<worktreePath>` tag in the
    task-notification an isolated subagent reports (on `queue-operation`, `user`
    and `queued_command` attachment lines only: hook-context and api-request
    lines can quote OTHER sessions). The path is what teardown removes when the
    task is archived, so it is read only from those, never guessed."""
    try:
        obj = json.loads(line)
    except ValueError:
        return
    if not isinstance(obj, dict):
        return
    cwd = obj.get("cwd") if isinstance(obj.get("cwd"), str) else ""
    att = obj.get("attachment")
    if obj.get("type") in ("queue-operation", "user") or (
            obj.get("type") == "attachment" and isinstance(att, dict)
            and att.get("type") == "queued_command"):
        for text in _strings(obj):
            for found in _WT_TAG_RE.findall(text):
                _add_worktree(rec, found, cwd)
    result = obj.get("toolUseResult")
    if isinstance(result, dict) and isinstance(result.get("worktreePath"), str):
        _add_worktree(rec, result["worktreePath"], cwd)
    message = obj.get("message")
    content = message.get("content") if isinstance(message, dict) else None
    if obj.get("type") != "assistant" or not isinstance(content, list):
        return
    for block in content:
        if not isinstance(block, dict):
            continue
        inp = block.get("input")
        cmd = inp.get("command") if isinstance(inp, dict) else None
        if block.get("name") != "Bash" or not isinstance(cmd, str):
            continue
        for word, base in _worktree_adds(cmd, cwd):
            _add_worktree(rec, word, base)


def _absorb(rec: dict, line: str) -> None:
    """Fold one raw transcript line into a scan record. Screened before parsing:
    a transcript is mostly assistant turns and tool results, and `json.loads` on
    every one of them is the cost this endpoint cannot pay."""
    # PR capture is scoped (see `_note_prs`); substring screen first, same
    # reason as below. A `gh pr` tool_use line has no URL yet, so screen for it.
    if ("github.com" in line and "pull" in line) or "gh pr " in line:
        _note_prs(rec, line)
    # All three spellings hold the one word, so a line without it (nearly
    # every line) is one pass and not three.
    if "worktree" in line and (
            '"worktreePath"' in line or "worktree add" in line
            or "<worktreePath>" in line):
        _note_worktrees(rec, line)
    # An assistant reply is the one non-user line with a fact to contribute:
    # whether the newest prompt's last answer was an API error. Substring tests
    # only, and it stays on this side of `json.loads`. See `_line_verdict`.
    fate, assistant = _line_verdict(line)
    _note_served(rec["tail"], rec, line, fate, assistant)
    if fate is not None:
        _mark_fate(rec["tail"], fate, line)
        # An ordinary reply is also the newest thing Claude has said: keep the
        # RAW line (one parse per scan, in `_condense_reply`), never an
        # API-error row. The List row prints its first line after the title.
        if fate is False:
            rec["reply_line"] = line
        return
    if '"user"' not in line and sessions.AI_TITLE_HINT not in line:
        return
    try:
        obj = json.loads(line)
    except ValueError:
        return  # truncated / partially-written line: skip it, keep the file
    if not isinstance(obj, dict):
        return
    title = sessions.ai_title(obj)
    if title:
        # Last one wins — the record is re-emitted every turn and the title
        # tracks the conversation. See claude_sessions.ai_title.
        rec["title"] = title
        return
    stopped_at = _interrupt_at(obj)
    if stopped_at is not None:
        # The reader hit stop: the row says so where the reply would go, and
        # says ONLY so — whatever Claude got out before the stop is not the
        # answer (Akshil, 2026-09-23: "always Interrupted by you, even though
        # we have first line of the response"). Clears the raw line still
        # waiting on `_condense_reply`, or that reply would win the scan.
        # Same age rule as that condense (Bugbot, PR #1317): a marker a
        # compaction replays after a LATER turn's reply is older than what
        # the record holds and leaves it alone. The reply it must not beat
        # may still be the raw line waiting for the end-of-scan condense, so
        # it is condensed here first — one extra parse on a stop, no more.
        _condense_reply(rec)
        held_at = float(rec.get("reply_at") or 0.0)
        if stopped_at and held_at and stopped_at < held_at:
            return
        rec["reply_line"] = ""
        rec["reply"] = _INTERRUPTED_REPLY
        rec["reply_at"] = stopped_at
        return
    prompt = _prompt(obj)
    if prompt is None:
        # Not a message — but a slash-command envelope is still worth ONE fact,
        # and for some sessions it is the only fact there is. First one wins,
        # like every other "first message" in this module. See `_title`.
        if not rec.get("command"):
            rec["command"] = _command(obj)
        return
    prompt["body"] = prompt["body"][:_BODY_MAX]
    rec["count"] += 1
    rec["tail"].append(prompt)
    if len(rec["tail"]) > _LISTING_MESSAGES:
        rec["tail"].pop(0)


#: What a stopped turn prints where a reply would go. Same words as the chat's
#: own status line for the marker (Turn.tsx `is-interrupt`).
_INTERRUPTED_REPLY = "Interrupted by you"


def _interrupt_at(obj: dict) -> float | None:
    """When the reader hit stop, if this user record is the CLI's marker for
    it (`tasks_store.is_interrupt_mark`), else None. A sidechain's marker is a
    subagent's, not this conversation's."""
    if obj.get("type") != "user" or obj.get("isSidechain"):
        return None
    message = obj.get("message")
    if not isinstance(message, dict):
        return None
    if not tasks_store.is_interrupt_mark(tasks_store.first_text(message.get("content"))):
        return None
    return tasks_store.epoch(obj.get("timestamp")) or 0.0


def _new_scan() -> dict:
    # Every reader of `command` uses `.get`, so a record built before this key
    # existed — one already in `_SCAN` when the module is hot-reloaded under the
    # dev server — degrades to "no command" instead of raising. A record from
    # before the assistant reply was dropped from this scan may still carry its
    # condensed `reply`; nothing reads it any more, so it is inert.
    return {"offset": 0, "size": -1, "count": 0, "tail": [], "title": "",
            "command": "", "reply_line": "", "reply": "", "reply_at": 0.0,
            "served_at": 0.0,
            "prs": [], "gh_pr_tool_ids": [], "worktrees": []}


def _condense_reply(rec: dict) -> None:
    """Boil the kept assistant line down to its first non-empty text line and
    drop the raw bytes. One `json.loads` per scan that read new bytes."""
    line = rec.get("reply_line") or ""
    if not line:
        return
    rec["reply_line"] = ""
    try:
        obj = json.loads(line)
    except ValueError:
        return
    if not isinstance(obj, dict) or obj.get("type") != "assistant":
        return
    message = obj.get("message")
    if not isinstance(message, dict):
        return
    # Own cap, wider than `_LAST_MESSAGE_MAX`: this line fills the row's whole
    # free width on a wide screen, so 200 characters would ellipsise early.
    # WHEN it was said, so the row can tell a reply to THIS turn from one left
    # over from the last (`_last_reply`). 0.0 for a record without a stamp,
    # which the row reads as "cannot tell — show it".
    said_at = tasks_store.epoch(obj.get("timestamp")) or 0.0
    # An OLDER row never beats the reply already held: a compaction replays
    # earlier rows after later ones (`_ORDER_SLACK`), and the one this guards
    # is the stop marker — a replayed pre-stop reply must not put Claude's
    # words back where "Interrupted by you" stands.
    held_at = float(rec.get("reply_at") or 0.0)
    if said_at and held_at and said_at < held_at:
        return
    for raw in str(tasks_store.first_text(message.get("content")) or "").splitlines():
        text = raw.strip()
        if text:
            rec["reply"] = text[:600]
            rec["reply_at"] = said_at
            return


# How much of a transcript one read takes (D1610). A scan used to take the file
# whole — the bytes, the same again decoded, the same again as lines: 300 MB of
# heap for one 115 MB transcript, and a decode and a split that each held the
# GIL for a tenth of a second. A block is folded up to its last newline and the
# rest is carried into the next, so the heap and the longest hold are both
# bounded by the block (plus the longest single line).
_SCAN_BLOCK = 4 * 1024 * 1024


def _read_scan(path: str, rec: dict) -> bool:
    """Fold everything from `rec["offset"]` to the file's last complete line
    into `rec`, a block at a time. False when the file could not be read: what
    was folded before the failure stays folded, and the offset says so.

    The offset only ever advances to a newline, so a record caught half-written
    is re-read whole on the next call rather than being dropped."""
    folded = False
    readable = True
    try:
        with open(path, "rb") as f:
            f.seek(rec["offset"])
            held: list[bytes] = []  # a line longer than a block, in pieces
            while True:
                block = f.read(_SCAN_BLOCK)
                if not block:
                    break
                cut = block.rfind(b"\n")
                if cut < 0:
                    held.append(block)
                    continue
                held.append(block[:cut + 1])
                data = b"".join(held) if len(held) > 1 else held[0]
                held = [block[cut + 1:]] if cut + 1 < len(block) else []
                rec["offset"] += len(data)
                for line in data.decode("utf-8", "replace").split("\n"):
                    if line.strip():
                        _absorb(rec, line)
                folded = True
    except OSError:
        readable = False
    if folded:
        _condense_reply(rec)
    return readable


def _scan(path: str) -> dict | None:
    """One transcript's cheap facts — how many messages, the last three, and the
    current ai-title — read INCREMENTALLY.

    Transcripts are append-only, so a file that grew is re-read only from the
    byte where the last complete line ended (`_read_scan`). That is what makes
    a listing over a machine's whole session history affordable on every poll:
    the first call pays for the file once, and every call after it pays for
    the turn that happened since.
    """
    found = _transcript_stat(path)
    if found is None:
        return None  # vanished mid-listing: costs this task, not the listing
    size = found[0]
    held = rec = _SCAN.get(path)
    if rec is not None and rec["size"] == size:
        return rec
    if rec is None or size < rec["offset"]:
        rec = _new_scan()  # a shrunk file was replaced: re-read from the top
    if not _read_scan(path, rec):
        return rec if rec["size"] >= 0 else None
    rec["size"] = size
    # PUT BACK ONLY OVER THE RECORD THIS READ STARTED FROM (D1610). A build
    # holds the build lock and so does `_reindex`'s swap, but the export, the
    # teardown and the queue read through here with no lock: one of them could
    # start on an adopted record, be overtaken by the swap, and then write the
    # adopted record back over the fresh one — settled, so `tasks_index.save`
    # would store another derivation's facts. Overtaken, the read is taken
    # again from the record that is there now.
    with _SCAN_LOCK:
        if _SCAN.get(path) is held:
            _SCAN[path] = rec
            return rec
    return _scan(path)


def _rescan(path: str) -> dict | None:
    """One transcript read again from byte zero into a NEW record, `_SCAN`
    untouched — what `_reindex` swaps in for a record an older derivation
    wrote. None for a file that cannot be read."""
    try:
        size = os.path.getsize(path)
    except OSError:
        return None
    rec = _new_scan()
    if not _read_scan(path, rec):
        return None
    rec["size"] = size
    return rec


def _one_line(text: str) -> str:
    """A message as a ROW can show it: its first non-empty line, capped.

    The shell clamps the line it draws to one line anyway; doing it here is what
    keeps the clamp from being paid for in bytes on every poll, and it is the
    same rule the title takes (`_title` → first line, 200 characters)."""
    for line in str(text or "").splitlines():
        stripped = line.strip()
        if stripped:
            return stripped[:_LAST_MESSAGE_MAX]
    return ""


# The message states that mean the words actually REACHED a session — a chat
# prompt read off the transcript, a send still on its way there, a scheduled
# occurrence that fired (`error` is one that fired and whose turn then died).
# Everything else — pending, missed, cancelled, skipped — is a message the user
# has not sent yet or never did, and `_last_message` refuses it.
_SAID_STATES = (schedule.SENT, schedule.SENDING, "error")


# A slash command as the reader TYPES it — "/compact", "/clear", "/model haiku",
# "/making-a-release" — before the CLI has turned it into its envelope. One
# leading slash, a word, optional arguments; a path ("/Users/…") has a second
# slash and is not one. Kept in step with what `tasks_store.slash_command`
# reads back out of the envelope.
_TYPED_SLASH = re.compile(r"^/[A-Za-z][\w-]*(?::[\w-]+)?(?:\s|$)")


def _typed_slash_command(text) -> bool:
    return bool(_TYPED_SLASH.match(str(text or "").strip()))


def _last_message(messages: list[dict], queued: bool = False,
                  now: float = 0.0) -> dict | None:
    """THE NEWEST MESSAGE THE USER SENT IN THIS TASK — `{role, text, at}` with
    `role` always `"user"` — or None for a task nobody has said anything in yet.

    A QUEUED MESSAGE COUNTS AS SENT (Akshil, 2026-09-21: "give the name to be
    the name of the queued task"). While a folder's run keeps a message in the
    line, that message is still `pending` on disk, so the row kept the PREVIOUS
    send as its title and read as the old task with a dashed ring. The reader's
    model is the other way round — a queued task is simply an in-progress one
    that will take longer — so with `queued` set, a pending entry whose time
    has come (`queue_at` <= `now`) is a candidate too. One that has NOT come is not:
    a message scheduled for tomorrow into the same conversation is newer than
    the queued one and is not what is waiting to run.

    Read off the MERGED thread (`_merge` + `_fold_sent_mark`), the same list
    the row's `messages` are cut from, so the two can never disagree: the send
    that has not reached disk yet titles the row in the same poll it appears as
    `messages[0]`, and a scheduled occurrence that fired titles it too. One
    that has NOT fired does not (`_SAID_STATES`): it is the newest message in
    the thread, but it is not one the user has sent.

    Claude's replies are deliberately not candidates: a card titled by the
    reader's own words says what the task IS ("run the migration"), where a
    card titled by the answer said what Claude had just done about it — a title
    that changed under the reader with every turn and read as a wall of status
    lines rather than a wall of tasks (Akshil, 2026-09-19). The row's
    `blocked_reason` already carries the one reply a listing cares about.

    `role` stays on the shape so a client that predates this rule keeps
    reading the field the same way; it is simply never `"assistant"` now.
    """
    for message in reversed(messages):
        state = str(message.get("state") or "")
        if state not in _SAID_STATES and not (
                queued and state == schedule.PENDING
                and float(message.get("queue_at") or message.get("at") or 0.0)
                <= now):
            continue
        text = _one_line(message.get("body"))
        # A typed "/compact" is not what the task is about. On disk the CLI
        # files it as an envelope and `_prompt` drops it; the LIVE send mark
        # carries the raw words, and for the seconds the command ran the row
        # was titled "/compact" (Akshil, 2026-09-24, screenshot).
        if text and _typed_slash_command(text):
            continue
        if text:
            # WHEN IT WAS SAID, not when it was asked for: a scheduled message's
            # `at` is its calendar due time and never moves, so a Run-now on a
            # later-dated message would carry a stamp still in the future and
            # `_last_reply` would hide Claude's answer until that day came
            # (Bugbot, PR #1295). `ran_at` is when it actually reached the
            # session; a queued one has not yet, and `queue_at` is when it
            # joined the line. A chat prompt has neither and keeps `at`.
            at = (float(message.get("ran_at") or 0.0)
                  or float(message.get("queue_at") or 0.0)
                  or float(message.get("at") or 0.0))
            return {"role": "user", "text": text, "at": at}
    return None


#: What a queued row prints where a reply would go. The status word, said once
#: more in the reply's slot (Akshil, 2026-09-21: "Queued") — the reader asked
#: for the row to stop quoting the previous turn's answer under a new task.
_QUEUED_REPLY = "Queued"


def _last_reply(rec: dict | None, status: str, said: dict | None) -> str:
    """The first line of Claude's newest reply, or what stands in for it.

    THE REPLY BELONGS TO A TURN (Akshil, 2026-09-21: "when the task starts, it
    is a new task but the response is from the older task"). A row titled by
    the reader's newest message used to print, after it, the answer to the
    message BEFORE — the transcript's last assistant line, which a new send
    does not erase. So:

    * a `queued` row says `Queued` — its message has not been answered and
      the old answer is not about it;
    * any other row prints the reply only if it is NEWER than the message the
      row is titled by. Blank until Claude answers this turn, on every status,
      not only the one after a queue promotion: a running chat's second send
      has exactly the same stale answer under it.

    A reply with no stamp (a scan record from before `reply_at`, hot-reloaded)
    is shown: "cannot tell" must not read as "hidden".
    """
    if status == "queued":
        return _QUEUED_REPLY
    if rec is None:
        return ""
    reply = str(rec.get("reply") or "")
    if not reply or said is None:
        return reply
    reply_at = float(rec.get("reply_at") or 0.0)
    said_at = float(said.get("at") or 0.0)
    if reply_at and said_at and reply_at < said_at:
        return ""
    return reply


def _full_prompts(path: str) -> list[dict]:
    """Every prompt in a transcript, bodies untruncated. The expensive read, and
    the one only the Show-more endpoint makes."""
    try:
        size = os.path.getsize(path)
    except OSError:
        return []
    cached = _FULL.get(path)
    if cached is not None and cached[0] == size:
        return cached[1]
    prompts: list[dict] = []
    try:
        with open(path, "r", encoding="utf-8", errors="ignore") as f:
            for line in f:
                # The same widening as `_absorb`'s, for the same reason and
                # ahead of the same parse: the thread path and the listing path
                # have to agree about a failed turn or the row and the messages
                # it opens contradict each other.
                fate, assistant = _line_verdict(line)
                _note_served(prompts, None, line, fate, assistant)
                if fate is not None:
                    _mark_fate(prompts, fate, line)
                    continue
                if '"user"' not in line:
                    continue
                try:
                    obj = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(obj, dict):
                    continue
                prompt = _prompt(obj)
                if prompt is not None:
                    prompts.append(prompt)
    except OSError:
        return []
    if len(_FULL) >= _FULL_MAX:
        _FULL.clear()
    _FULL[path] = (size, prompts)
    return prompts


# ------------------------------------------------------------------ messages


def _body_key(text) -> str:
    """The form a body is compared in, on both sides of the join. Truncated the
    same way the listing truncates, so a listing message and a full-thread
    message of the same prompt still match each other."""
    return str(text or "").strip()[:_BODY_MAX].strip()


def _entry_at(entry: dict) -> float:
    """**When the message was SCHEDULED FOR** — its due time, and nothing else.

    This used to read `fired` first, and that was the bug behind the one thing
    the calendar must not get wrong. A message scheduled for Thursday and caught
    up on Saturday (which is the ordinary outcome of an unbounded queue, SCH-3b)
    was stamped Saturday, so its chip left the column the user picked and
    appeared on the day they happened to reopen the app — a row that silently
    rewrote what had been asked for.

    `due` is a fact about the ASK and never moves; when it actually ran is a
    second, separate fact, and `_entry_ran_at` is where that lives. The
    fallback to `fired` covers only an entry with no readable due time at all
    (a hand-edited store), where the alternative is placing it at the epoch.
    """
    return (tasks_store.epoch(entry.get("due"))
            or tasks_store.epoch(entry.get("fired")) or 0.0)


def _queue_at(entry: dict) -> float:
    """**When the message joined the LINE** — its due time, or the moment Run
    now was pressed on it if that came first.

    The counterpart of `_entry_at`, and split from it for the reason that
    function exists at all: the two questions are different facts about one
    entry. `_entry_at` is what was ASKED FOR — it places the chip on the
    calendar and must never move, which is why `run_now` does not rewrite `due`.
    This is what is WAITING TO GO, and Run now on a message due next Tuesday, in
    a folder somebody else is holding, really is waiting to go (browser QA,
    2026-09-12: the row fell back to `upcoming` the moment the optimistic paint
    cleared, and the scheduler would not have sent it until Tuesday).

    Everything that reads "due ≤ now" for a QUEUE purpose reads this;
    everything that draws a time reads `_entry_at`. `schedule._queue_due` is the
    same rule on the scheduler's side, and a line listed here in one order and
    sent there in another is worse than no line at all.
    """
    due = _entry_at(entry)
    asked = tasks_store.epoch(entry.get("run_now_at"))
    if not asked:
        return due
    return min(due, asked) if due else asked


def _entry_ran_at(entry: dict) -> float:
    """When a scheduled message ACTUALLY ran — 0.0 for one that has not.

    `fired` is the claim stamp, written the instant before the helper is
    spawned, so it is this side's best answer for every entry that got away.
    The join in `_merge` improves on it where it can: a message that reached a
    transcript has the session's own timestamp for the prompt, which is what
    the thread is ordered against everywhere else."""
    return tasks_store.epoch(entry.get("fired")) or 0.0


def _entry_state(entry: dict) -> str:
    """A scheduled entry's state in the thread's vocabulary.

    Two narrowings, both taken from schedule-lib.ts so the server and the page
    cannot describe one entry differently:

    * an OCCURRENCE that did not run was **skipped**, whoever decided it — the
      user's cancel and the loop's own missed verdict both mean "this run of a
      repeating message did not happen", and filing the second under a fault
      made routine behaviour look like breakage;
    * `sent` only means the session STARTED. A turn that then died is an
      **error**, because `state` is the only field in the frozen message shape
      that can say so (`turn` is a lifecycle, not an outcome).
    """
    state = str(entry.get("state") or "")
    turn = str(entry.get("turn") or "")
    if state in (schedule.CANCELLED, schedule.MISSED) and entry.get("template_id"):
        return "skipped"
    if state == schedule.SENT and turn in ("failed", "unknown"):
        return "error"
    return state


def _entry_turn(entry: dict) -> str:
    """How the turn a scheduled message started is going: "" while it is in
    flight, `done` once it ended, `cancelled` for one the user stopped,
    `unknown` where the watcher said so.

    THE STORE IS THE AUTHORITY on "in flight", and this deliberately no longer
    folds transcript liveness in. `turn` is written exactly once, when the
    turn ends, and the sweep closes an abandoned turn as `unknown` within one
    tick (schedule.py `_claim_due`) — so `sent` with no `turn` IS a running
    turn, whatever the transcript's mtime says. Folding liveness in was the
    board's half of the queue/board desync: a turn thinking through a long
    tool call appends nothing for minutes, this read that as `idle`, and
    `_message_verdict` then filed a RUNNING task under Done — the board said
    finished while the dock, reading the store, said thinking. The dock's own
    live list has always been `sent && !turn`; this makes the board read the
    same store fact instead of second-guessing it with a heuristic that
    exists for pure chat turns (which have no watcher and keep it —
    `_turn_of_newest_chat`).

    `cancelled` passes through by name rather than collapsing into `done`:
    the dock and the schedule list say "Stopped" for it, and the board's rows
    must use the same word. The LANE is still Done (`_message_verdict`) —
    a stop the user asked for is a settled outcome, not a fault."""
    turn = str(entry.get("turn") or "")
    if turn in ("unknown", "cancelled"):
        return turn
    if turn:
        return "done"
    return ""


def _scheduled_message(entry: dict, at: float, ran_at: float,
                       anchor: str, prompt: dict | None = None,
                       held: bool = False) -> dict:
    state, turn = _entry_state(entry), _entry_turn(entry)
    limited = False
    # THE TRANSCRIPT HAS THE LAST WORD ON A FINISHED TURN (Akshil, 2026-11-23:
    # "even when my task is done it shows blocked … if it is blocked there must
    # be an error at the bottom of the chat"). The watcher's verdict is a
    # second-hand reading of the same turn — `unknown` when it lost track,
    # `failed` off a closing record — while the chat draws what the transcript
    # holds. So once the turn is over (never while it runs, never over a
    # Stop) and the prompt it became has a reply on file, that reply decides:
    # an answer is done, an error row (`_line_verdict`) is blocked — and a
    # usage-limit row is `limited`, the same fact `_chat_message` carries. A
    # prompt nothing answered keeps the watcher's word: the chat draws its own
    # red line for a turn that died (agent.py `_died_mid_turn`).
    fate = _prompt_fate(prompt, held)
    if (fate is not None and str(entry.get("state") or "") == schedule.SENT
            and turn not in ("", "cancelled")):
        if fate:
            state = "error"
            limited = bool(prompt.get("limit"))
        else:
            state, turn = schedule.SENT, "done"
    return {
        "message_id": "",
        "kind": "scheduled",
        "body": str(entry.get("message") or ""),
        # TWO times, because a scheduled message genuinely has two and they
        # disagree whenever the app was closed at the wrong moment. `at` is what
        # was asked for; `ran_at` is what happened. See `_entry_at`.
        "at": at,
        "ran_at": ran_at,
        # When it joined the folder's LINE — `at`, or the Run-now press if that
        # came first (`_queue_at`). `_last_message` reads this, not `at`, to
        # tell a queued message from one scheduled for later: a Run-now on
        # tomorrow's message is in the line today.
        "queue_at": _queue_at(entry),
        "state": state,
        # One shape for both kinds: true when the transcript says this run
        # ended on the plan's usage limit (see above).
        "limited": limited,
        "limit_resets_at": _raw_limit_reset(prompt),
        # When the turn's verdict LANDED — 0.0 until it has (and for entries a
        # pre-stamp version of the store wrote). `ran_at` is when the run
        # started; this is when it was pronounced over, which is the moment
        # `_verdict_outvotes_live` measures the transcript's tail against.
        "turn_at": tasks_store.epoch(entry.get("turn_at")) or 0.0,
        "unread": False,
        "entry_id": str(entry.get("id") or ""),
        "template_id": str(entry.get("template_id") or ""),
        # Was this message PLANNED for its time, or does it merely have one?
        # A task typed into the List or the Board with the when-row untouched
        # runs now because now is the form's default — nobody put it on a
        # calendar, so the calendar does not draw it (schedule-lib.taskChips).
        # False for every entry stored before the flag existed, which is the
        # right reading: they all came from a form that asked for a time.
        "immediate": bool(entry.get("immediate")),
        "turn": turn,
        "anchor": anchor,
    }


# How long past the reset (and the comeback's minute of grace) a pending
# comeback keeps a clock-resolved limit paused (`_prompt_fate`'s `held`). A
# comeback the queue holds, or one a sleeping Mac has not sent, must not leave
# the row reading Paused for as long as the window has in fact been open.
_COMEBACK_HELD_SLACK_SEC = 600.0


def _comeback_holds(prompt: dict, now: float | None = None) -> bool:
    """Is this limited prompt still inside the span a pending comeback holds it
    paused — its reset, plus the comeback's grace, plus `_COMEBACK_HELD_SLACK_SEC`?
    True when the reset is unknown (the clock resolves nothing then anyway)."""
    resets_at = float(prompt.get("resets_at") or 0.0)
    if resets_at <= 0.0:
        return True
    now = time.time() if now is None else now
    return now < resets_at + schedule.COMEBACK_GRACE_S + _COMEBACK_HELD_SLACK_SEC


def _prompt_fate(prompt: dict | None, held: bool = False,
                 now: float | None = None) -> bool | None:
    """What the CHAT shows under this prompt, as the status reads it: True for
    an error row at the bottom of its turn, False for an answer (or a limit row
    the chat has stopped drawing — `_limit_resolved`), None for nothing yet.

    `held`: a usage-limit comeback is still PENDING on this task, so a limit
    whose reset has passed is not over yet — the comeback is due a minute (or,
    with the Mac asleep, longer) after it, and until it sends the row stays
    paused rather than flipping to done, or to In Progress off the limit row's
    own liveness window (`_limit_outvotes_live`, QA 2026-12-07). Bounded
    (`_comeback_holds`): ten minutes past the comeback's due time the clock
    resolves the limit whether or not the comeback has sent."""
    if prompt is None:
        return None
    fate = prompt.get("failed")
    if fate and _limit_resolved(prompt, now) and not (held and _comeback_holds(prompt, now)):
        return False
    return fate


def _chat_message(prompt: dict, held: bool = False) -> dict:
    fate = _prompt_fate(prompt, held)
    return {
        "message_id": "",
        "kind": "chat",
        "body": prompt["body"],
        "at": prompt["at"] or 0.0,
        # A typed message was scheduled for the moment it was typed: there is
        # no gap for the two stamps to disagree across, so they are the same
        # number rather than `ran_at` being an absence the client has to
        # special-case per kind.
        "ran_at": prompt["at"] or 0.0,
        # A typed message was delivered the moment it was typed. The state
        # vocabulary is the schedule's, and `sent` is the word in it for that.
        "state": schedule.SENT,
        # A typed message carries no verdict stamp — only the watcher writes
        # one — and 0.0 is how every stamp here says "never".
        "turn_at": 0.0,
        "unread": False,
        "entry_id": "",
        "template_id": "",
        # A chat turn whose LAST answer was an API error did not happen, and
        # `error` is the word `_message_verdict` reads as blocked. Hardcoding
        # `done` here was the whole of R2-3/R2-14: a turn that died with the
        # Wi-Fi sat in the Done lane looking answered. `state` stays `sent` —
        # the message really was delivered, and the verdict is what changes.
        "turn": "error" if fate else "done",
        # …AND WHETHER THAT FAILURE WAS THE PLAN'S USAGE LIMIT, which is a
        # different thing to a reader and to the row: nothing is broken, there
        # is nothing to retry, and the chat has already scheduled the
        # continuation for the moment the window reopens (PR #1107). The row
        # turns it into `blocked_reason: "usage_limit"` and `resumes_at`; the
        # verdict itself stays `error`, because the turn really did not finish.
        "limited": bool(fate) and bool(prompt.get("limit")),
        "limit_resets_at": _raw_limit_reset(prompt),
        "anchor": prompt["anchor"],
    }


# How far back of the merged thread a live send looks for ITSELF before deciding
# it is not there yet. The transcript's own clock and this process's clock are
# the same machine's, but a prompt is stamped by Claude Code when it WRITES the
# record and the mark is stamped when the page pressed send — and the CLI takes
# a moment to get going. Wide enough to cover that gap, and no wider: beyond it
# the same words are a person saying the same thing twice, which is two
# messages and must read as two.
_SENT_MARK_WINDOW_SEC = 15.0


def _sent_message(mark: dict) -> dict:
    """The live send, shaped as a message — the newest one in the thread.

    A SCHEDULE-ENTRY message, deliberately, and not a chat one: `state: "sent"`
    with `turn: ""` is the one shape `_message_running` reads as a turn in
    flight, so the row derives `in_progress` from the thread itself rather than
    from a second rule about marks that `_status` would have to know. The row
    shows the words and turns its ring on in the same poll, off one fact.

    Every id field is empty because there is nothing on disk to point at yet:
    no entry made this message, no template, and there is no transcript record
    to anchor a scroll on. `at` and `ran_at` are both the moment the send
    happened — the two can only disagree for a message that WAITED for a time,
    and this one was typed and sent in the same breath (`_chat_message` says
    the same thing for the same reason). `immediate` is True for that same
    reason, so no calendar draws a chip for it.
    """
    at = float(mark.get("at") or 0.0)
    return {
        "message_id": "",
        "kind": "scheduled",
        "body": str(mark.get("text") or ""),
        "at": at,
        "ran_at": at,
        "state": schedule.SENT,
        "turn_at": 0.0,
        "unread": False,
        "entry_id": "",
        "template_id": "",
        "immediate": True,
        "turn": "",
        "anchor": "",
    }


def _fold_sent_mark(messages: list[dict], mark: dict) -> bool:
    """Add the live send to `messages` as its newest — unless it is ALREADY
    there. True when one was added (the caller owes the count a message).

    THE DEDUPE IS THE WHOLE FUNCTION. A mark is a claim about a message that is
    on its way to disk, and the moment it arrives the thread holds it for real:
    keeping both would show the user their own sentence twice for whatever was
    left of the fifteen seconds, in a list whose entire promise is that a
    scheduled message and the prompt it became are ONE message (`_merge`).

    Two ways the same send can already be in the thread, and both are checked
    on the body, stripped and compared whole — the same join `_merge` makes,
    for the same reason: the text is handed to the session verbatim.

    * **A TRANSCRIPT PROMPT.** Time-qualified, at or after the mark's own moment
      less `_SENT_MARK_WINDOW_SEC`: an OLD prompt with the same words is a
      different message (the user asking the same thing again is the ordinary
      way a chat works), and only one written around the moment of this send can
      be this send.
    * **A SCHEDULED ENTRY.** NOT time-qualified, and deliberately: an entry
      already in the store IS this message — it has its own row in the thread,
      its own state, its own verdict — and its `at` is the time it was DUE,
      which for a caught-up run is days away from when it actually went. Time
      cannot be the test there, and the body is enough: the entry says what was
      sent.

    A mark with no words at all (a caller that only wanted the liveness floor)
    adds nothing: there is no message to show, and an empty bubble in the thread
    would be worse than the ring on its own.
    """
    body = _body_key(mark.get("text"))
    if not body:
        return False
    floor = float(mark.get("at") or 0.0) - _SENT_MARK_WINDOW_SEC
    for message in messages:
        if _body_key(message["body"]) != body:
            continue
        if message["kind"] != "chat":
            return False  # the entry this send came from is already the message
        if max(message["at"] or 0.0, message["ran_at"] or 0.0) >= floor:
            return False  # the prompt landed; the mark has nothing left to say
    messages.append(_sent_message(mark))
    return True


# How far outside an entry's own run (`fired` … `turn_at`) a prompt's timestamp
# may sit and still be the prompt that entry became: clocks and write order.
_MERGE_SLACK_S = 60.0


def _merge(prompts: list[dict], entries: list[dict]) -> list[dict]:
    """One thread, oldest first, with the scheduled entries joined onto the
    prompts they became.

    The join is on the body — `_send` hands the entry's message to the session
    verbatim — and where several prompts carry the same body (a daily message
    into a chained session, which is the normal case, not the exotic one) the
    nearest in time wins and is consumed, so N occurrences match their own N
    prompts in order rather than all piling onto the first.

    **What the match may and may not move.** It fills in `ran_at` (the
    transcript's own timestamp for the prompt, which is the most accurate answer
    anything here has to "when did this actually happen") and the `anchor` that
    scrolls to it. It does NOT touch `at`. Writing the prompt's timestamp over
    `at` was the original shape and it lost the schedule: a message due two days
    ago and caught up today became a message due today, so the calendar drew its
    chip in a column the user had never picked. The distance heuristic still runs
    on `at`, which is right — the due time is what an occurrence is nearest to.
    """
    taken: set[int] = set()
    messages: list[dict] = []
    # A comeback still waiting to send keeps a clock-resolved limit paused
    # (`_prompt_fate`'s `held`).
    held = _comeback_at(entries) > 0
    for entry in entries:
        at = _entry_at(entry)
        ran_at = _entry_ran_at(entry)
        anchor = ""
        matched = None
        if str(entry.get("state") or "") in _IN_TRANSCRIPT:
            body = _body_key(entry.get("message"))
            best = None
            # THE PROMPT AN ENTRY BECAME SITS INSIDE ITS OWN RUN (D1717): not
            # before the send (`fired`), not after the turn's verdict
            # (`turn_at`). Body alone joined a re-ask's old, answered entry
            # onto the same words typed again later ("again"), so a prompt
            # that had just failed read Done and was never retried.
            verdict_at = (tasks_store.epoch(entry.get("turn_at")) or 0.0
                          if entry.get("turn") else 0.0)
            # The lower bound is the entry's FIRST possible send: a claim put
            # back (`_LEAVE_PENDING`) and claimed again stamps `fired` anew,
            # after a prompt the first claim may already have delivered.
            made = tasks_store.epoch(entry.get("created")) or 0.0
            sent_from = min(ran_at, made) if ran_at and made else ran_at
            for j, prompt in enumerate(prompts):
                if j in taken or _body_key(prompt["body"]) != body:
                    continue
                asked = prompt["at"] or 0.0
                if asked and ((sent_from and asked < sent_from - _MERGE_SLACK_S)
                              or (verdict_at
                                  and asked > verdict_at + _MERGE_SLACK_S)):
                    continue
                distance = abs((prompt["at"] or 0.0) - at)
                if best is None or distance < best[0]:
                    best = (distance, j)
            if best is not None:
                taken.add(best[1])
                matched = prompts[best[1]]
                ran_at = matched["at"] or ran_at
                anchor = matched["anchor"]
        messages.append(_scheduled_message(entry, at, ran_at, anchor, matched,
                                           held))
    for j, prompt in enumerate(prompts):
        if j not in taken:
            messages.append(_chat_message(prompt, held))
    # Ascending, because that is the order the ids are in. Position in the file
    # breaks a tie between two messages recorded in the same second — a
    # transcript is append-only, so later in the file is later in time.
    messages.sort(key=lambda m: m["at"])
    for n, message in enumerate(messages, 1):
        message["message_id"] = tasks_store.format_message_id(n)
    return messages


def _turn_of_newest_chat(messages: list[dict], live: bool,
                         dead: bool = False) -> None:
    """The newest chat message is the one whose turn may still be running; every
    older one has been answered by definition.

    `dead` is the caller's word that the run serving that prompt DIED WITHOUT
    FINISHING IT (`_dead_turn`): its process is gone, its `out.jsonl` never
    reached the `result` row every turn ends on, and nobody pressed Stop. Not
    live and dead is `error` — the same word an API failure writes — so the
    row reads Blocked with the red ring and Retry, instead of `done` with no
    reply under it (the host killed mid-turn read Done within ten seconds,
    while the chat still said "Running outside this app"; Sina, 2026-10-31).
    Live outranks it: a run that is writing is not dead, whatever an older run
    dir says."""
    for message in reversed(messages):
        if message["kind"] == "chat":
            # NOT over an API failure. The failed turn is a FACT read out of
            # the transcript (`_line_verdict`); liveness is a heuristic about the
            # file's mtime, and letting it write "" / "idle" here handed the
            # broken turn straight back to Done — the R2-3 defect surviving its
            # own fix, one function later.
            if message["turn"] != "error":
                message["turn"] = "" if live else ("error" if dead else "idle")
            return


# --------------------------------------------------------------- the statuses


def _message_running(message: dict) -> bool:
    """Is THIS message's run happening right now?

    Two shapes and no third. `sending` is the scheduler holding a send it has
    spawned and not heard back from; `sent` with a turn that has not reported an
    end is a turn in flight. `_entry_turn` writes "" for exactly that case (and
    `_turn_of_newest_chat` writes "" over the newest typed prompt while the
    transcript is live), which is why the empty string is the running answer
    here rather than an absence to be defaulted away.

    `unknown` is deliberately NOT running: the watcher said it stopped being
    able to tell, and reporting that as work in progress is the frozen
    progress-bar lie. `error` is not running either, for the stronger reason:
    the transcript already holds the API failure that ended the turn.
    """
    state = message["state"]
    if state == "sending":
        return True
    return state == "sent" and message["turn"] in ("", "running")


def _message_archived(message: dict, filed: bool) -> bool:
    """Is this message filed away — out of the conversation the task is having?

    TWO ways in, and the second is the cascade:

    * the message's own state says so. `cancelled` and `skipped` are the two —
      a run the user called off, and an occurrence that never happened. Neither
      is an outcome anybody is waiting to read.
    * the TASK is archived, and archiving a task archives what is in it. The one
      exception is a message that is still RUNNING: a run cannot be filed away
      while it is happening, so it keeps going, the task keeps reading In
      Progress (`_status` asks about running first), and the whole task falls
      into Archive by itself the moment the run ends. Nothing has to remember to
      finish the job later — the derivation simply answers differently once the
      last message stops running.
    """
    if message["state"] in ("cancelled", "skipped"):
        return True
    return filed and not _message_running(message)


def _message_verdict(message: dict) -> str | None:
    """What this message has to SAY about how it went — or None when it has
    nothing to say yet.

    None is the interesting answer and it is what makes a recurring task read
    correctly. A `pending` message is a promise, not a report: a task whose last
    run finished and whose next occurrence is already on the books has unread
    OUTPUT sitting in it, and filing it under Upcoming because the newest row in
    the thread happens to be in the future hides exactly the thing the person
    has to look at. So a pending message says nothing and the run before it
    speaks (`_status`).

    `missed` stays `done`, unchanged: it is only reachable at all on an install
    that set FUSED_RENDER_SCHEDULE_MAX_LATE (a missed OCCURRENCE reads as
    `skipped`), the row already paints it red off the `failed` flag, and
    promoting it to the Blocked lane is a separate decision nobody has made.

    A scheduled `sent` with NO turn yet is the other promise: the session
    started and the watcher has not pronounced it over, so it has nothing to
    say — it is RUNNING (`_message_running`), not done. Answering `done` here
    was the premature-Done half of the queue/board desync: in the window
    between the spawn and the watcher's first report (no claude_session_id in
    the busy set yet, no transcript to be live) the board filed a running task
    under Done while the dock said thinking. Scheduled only: a CHAT message's
    empty turn means the transcript's own liveness ran out, which has no
    watcher behind it and keeps its old reading.

    A turn the user STOPPED (`cancelled`) still answers `done` — the lane for
    a settled outcome — and the word "Stopped" rides on the message's `turn`
    (`_entry_turn`), so the board and the dock describe the stop identically.

    `error` joins `unknown` in the blocked answers: it is a chat turn whose
    last reply out of the transcript was an API failure (`_line_verdict`), which is a
    turn nobody answered — the same reader-must-do-something fact `unknown`
    carries, arrived at from the transcript instead of from the watcher.
    """
    state = message["state"]
    if state == "error":
        return "blocked"
    if state == "sent":
        if message["turn"] in ("unknown", "error"):
            return "blocked"
        if message["kind"] == "scheduled" and not message["turn"]:
            return None
        return "done"
    if state == "missed":
        return "done"
    return None


def _waiting(messages: list[dict], filed: bool) -> bool:
    """Is there anything in this task still to come?

    THE OTHER HALF OF UPCOMING, and the half that was missing (Akshil,
    2026-08-18: an Upcoming card could not be dragged into In Progress any more).
    "No output yet" was read as enough on its own, which put every session whose
    transcript surfaces no prompt at all — one that ran only `/clear`, or
    `/making-a-release` — into Upcoming. On one real machine that was every card
    in the lane: nine of them, each with `message_count: 0`.

    Those cards are unrunnable BY CONSTRUCTION and correctly so — the drag into
    In Progress fires a pending message and they have none — so the lane filled
    up with the only cards in it that could not do the one thing it exists for.
    The lane was the lie, not the drag: `dropLanes` was refusing a drop on a card
    that had nothing to drop.

    So Upcoming means work that has not happened but is going to, which is a
    message still WAITING: not filed away, and with no verdict yet
    (`_message_verdict` answers None for exactly the promises). A task with none
    of those and nothing to report is over, and `done` is where it goes — the
    same answer this server gave before the derivation landed ("a task with
    nothing in it happened and is over"), for the same reason.
    """
    return any(not _message_archived(m, filed) and _message_verdict(m) is None
               for m in messages)


def _speaker(messages: list[dict], filed: bool) -> dict | None:
    """The message a task's status is reading off: the most recent one that is
    neither filed away nor still waiting to happen.

    "Most recent" is position in the thread, which `_merge` has already ordered
    by time. Skipping the archived ones is what makes filing a message a real
    gesture: cancel the newest message and the one before it speaks again.
    """
    for message in reversed(messages):
        if _message_archived(message, filed):
            continue
        if _message_verdict(message) is not None:
            return message
    return None


def _archive_record(session_id: str, triage: dict) -> dict | None:
    """This session's `archived` record, or None. The only triage word still
    read here — see `_FILED`."""
    record = triage.get(session_id) if session_id else None
    if isinstance(record, dict) and record.get("status") == _FILED:
        return record
    return None


def _filed_at(record: dict) -> float:
    """When the filing was made, epoch seconds, or 0.0 for a record that does
    not say.

    Stored as a string because that is the shape of the record (`set_triage.py`
    coerces every field it writes, so `at` is "1.0" and not 1.0), and parsed
    defensively for the same reason: a hand-edited file must cost a filing, not
    the page.

    0.0 means the record does not say WHEN, and `_revived` reads that as "no
    revival": a filing whose date is unknown cannot be shown to have been
    overtaken, and the alternative — treating it as older than everything —
    would make every archive the sessions Inbox has ever written (its own
    `set_triage.py` stamps nothing) revive itself on the very next poll. Every
    archive this app writes carries a stamp (`claude_sessions.write_triage`),
    so the door below is open for every filing a person can make here."""
    try:
        return float(record.get("at") or 0.0)
    except (TypeError, ValueError):
        return 0.0


def _revived(messages: list[dict], filed_at: float) -> bool:
    """Has this task DONE something since it was filed away?

    THE AUTOMATIC WAY OUT OF ARCHIVE IS ACTIVITY (Akshil, 2026-08-18): "if you
    want to move it to in progress or done, just type in a message inside that
    chat and it will automatically move". This door has to be a real one: the
    filing is dropped (`clear_triage`), not overlooked for one poll.

    The other door is the drag — a card lifted out of the Archive lane
    (`api_task_unarchive`) — and it is the SAME drop of the SAME record, which is
    why neither has to know about the other. Nothing here changes because a
    gesture exists: activity still un-files a task nobody dragged.

    WHICH ACTIVITY, and the distinction is the whole function. `ran_at` is when
    a message actually happened, so:

    * a run that was ALREADY IN FLIGHT when the task was filed started before
      the stamp. It does not revive anything — it keeps going, the card reads In
      Progress while it does (rule 1 in `_status`), and the task settles back
      into Archive when it ends. That is the promise the archive cascade already
      makes and it is unchanged.
    * a message that arrives AFTERWARDS — a prompt typed into the conversation,
      a run someone started — happened after the stamp, and that is new work in
      a task somebody had finished with. The filing is stale and goes.

    A message that has not happened yet does not count: `ran_at` is 0.0 until it
    does, so a run scheduled into an archived task revives it when it RUNS,
    which is when there is something to come back for.

    An unstamped filing revives on nothing at all — see `_filed_at`.
    """
    if filed_at <= 0:
        return False
    return any((m["ran_at"] or 0.0) > filed_at for m in messages)


def _running_now(session_id: str, live: bool, busy: set[str]) -> bool:
    """Is something happening in this conversation RIGHT NOW, whatever its
    messages say?

    Two independent halves, either of which is enough and neither of which is
    sufficient alone: `live` is the transcript mid-turn — or the sender's own
    word that a turn just started (`tasks_watch.mark_running`, folded into
    `live` by `_live`) — and `busy` is the scheduler waiting on a send it has
    not heard back from. A turn thinking through a long tool call appends
    nothing and reads as not-live; a session a human is typing into has no
    scheduler entry at all.

    The first seconds of a send used to have a third half here — the queue's
    admission reservation read as running (2026-09-12) — because nothing on
    disk said a turn had started until `claude` registered. #1163 answers that
    for every send, flag or no flag: the page marks the session the moment it
    sends and `_live` believes the mark. One mechanism for one fact; closing the
    double-spawn gap is the queue's own job and is now the manager's owner
    (`queue_manager.started`, filed by the admission).

    Its own function so `_status`'s first rule and anything else that has to ask
    cannot drift apart about what "running" means. The third way — a message of
    this task's own that is in flight — is `_message_running`, and `_status`
    asks both.

    A FOURTH half, checked first and only to say no: the queue manager's own
    word that this session's turn already ended (`tasks_watch.mark_turn_ended`,
    off the session host's `turn_ended`/`exited` event), for the one gap
    neither `live` nor `busy` can see through. On a folder handoff the manager
    knows the turn is over before anything on disk agrees — the registry row
    can still read `busy` until Claude Code next rewrites it, and the
    transcript's own tail is inside `session_liveness`'s window for the CLI's
    closing records, which land a beat later still. Both of those feed `live`
    (`_live`, `tasks_watch.live_from_registry`), so without this a finished
    task and the one the manager just handed the folder to could both read
    `in_progress` for as long as that gap lasts — never two OWNERS, but two
    rows saying so. `tasks_watch.is_turn_ended` is itself "ended, and nothing
    NEWER disagrees" (a fresher mark, or a registry row truly rewritten busy
    since), so this does not discount a genuinely new turn on the same
    session — only the stale echo of the one that just closed. `busy` is left
    alone: the scheduler holding a send in flight is an independent claim this
    function has never adjudicated, on this session or any other.
    """
    if not session_id:
        return live
    if session_id in busy:
        return True
    if live and tasks_watch.is_turn_ended(session_id):
        return False
    return live


# How much newer than its verdict the transcript's tail must be before the tail
# stops being the finished turn's own echo and starts being evidence of new
# work. The closing records land in the same breath as the verdict (the watcher
# stamps `turn_at` the moment the run reports done, seconds after the last real
# record) — this window absorbs that ordering jitter and clock skew, while a
# session genuinely still working appends records well past it.
#
# WIDENED FROM 5s (2026-08-21), then MOVED to `session_liveness` (2026-09-12).
# Five seconds only covered the watcher's own ordering jitter, and the CLI's
# teardown is slower than that on a busy machine: one late record dated 6-20s
# after `turn_at` put the board back on In Progress for the rest of the
# 45-second liveness window while the dock, which reads the store, had said
# finished — the same two-surface disagreement from the other side. 15s is the
# largest value that still lets a session which is GENUINELY still working keep
# its vote (TASK-001's pin is 27s past the verdict and must stay In Progress).
#
# The move is what the scheduler needed: `schedule._verdict_echo` weighs the
# same tail against the same stamp to stop the per-session hold holding a
# message against a turn that has already ended, and it may not import this
# router. One constant, two readers — see `session_liveness.VERDICT_ECHO_SEC`.
_VERDICT_ECHO_SEC = session_liveness.VERDICT_ECHO_SEC


def _verdict_outvotes_live(messages: list[dict], active: float) -> bool:
    """Is the transcript's liveness just the echo of a run that has already
    reported its verdict?

    THE 45-SECOND WINDOW LIES IN EXACTLY ONE DIRECTION (Akshil, 2026-08-19: "if
    finished in one, finished in the other"). The bottom-right queue card flips
    to finished within seconds of the result row landing — the watcher records
    the turn's verdict the moment it sees it — while this page kept answering In
    Progress for the rest of the liveness window, because the transcript's tail
    had been written to seconds ago. Of course it had: the records were the
    finished turn's OWN closing rows. Counting a run's obituary as a pulse is
    how the two surfaces disagreed about the same run for up to a minute.

    So: when the newest thing that actually HAPPENED in this thread is a
    scheduled run that has spoken (`_message_verdict` — done or failed), and no
    message claims to be running by its own state, bare liveness has nothing
    left to attest and the caller sets it aside. `ran_at` is the comparison on
    both sides because it is the one stamp that means "happened": a prompt the
    user types after the run is a chat message with a newer `ran_at`, so a
    genuinely new turn keeps its In Progress. The tie goes to the verdict — the
    prompt a scheduled run fired is consumed by the join (`_merge`) and cannot
    also stand on the chat side, so an equal stamp is the run's own.

    BUT THE VERDICT MAY ONLY SILENCE ITS OWN ECHO (TASK-001, Akshil,
    2026-08-19: a task wore the green Done ring while Claude was visibly still
    building the app in its session). A resolved turn is not the end of a
    conversation — the session can keep working with no new prompt to show for
    it (follow-up turns, background work), and none of that is a "message"
    here, so the newest thing that HAPPENED stayed the verdict for as long as
    the work ran and the suppression never lifted. `active` is the transcript's
    own answer — the timestamp of its newest real (non-housekeeping) record —
    and `turn_at` is the moment the watcher pronounced the turn over: a tail
    meaningfully newer than the verdict (`_VERDICT_ECHO_SEC`) is new work, and
    the transcript keeps its vote. An entry a pre-stamp store wrote has no
    `turn_at` and keeps the old rule — by the time such an entry matters its
    transcript has long gone stale anyway.

    Deliberately NOT consulted: `busy_sessions`. The scheduler holding a send in
    flight is an independent claim and `_running_now` keeps asking it whatever
    this answers — this function only decides whether the TRANSCRIPT gets a
    vote.
    """
    if any(_message_running(m) for m in messages):
        return False  # something really is in flight; liveness corroborates it
    verdict_at = 0.0
    resolved_at = 0.0
    other_at = 0.0
    for message in messages:
        happened = message["ran_at"] or 0.0
        if message["kind"] == "scheduled" and _message_verdict(message) is not None:
            verdict_at = max(verdict_at, happened)
            resolved_at = max(resolved_at, message["turn_at"] or 0.0)
        else:
            other_at = max(other_at, happened)
    if not (verdict_at > 0.0 and verdict_at >= other_at):
        return False
    if resolved_at > 0.0 and active > resolved_at + _VERDICT_ECHO_SEC:
        return False  # written to well after the verdict: that is a pulse
    return True


def _limit_outvotes_live(messages: list[dict]) -> bool:
    """Is the transcript's liveness the echo of a turn the PLAN'S USAGE LIMIT
    ended?

    The same shape as `_verdict_outvotes_live` and for the same reason, from
    the other road. A chat turn that hits the limit is over — the CLI writes
    the failure row and the `-p` run is reaped — but the failure row is itself a
    write, so the 45-second window read the corpse as a pulse and the board put
    the task in In Progress with the red failed ring on it, which is two
    answers about one run (Akshil's screenshot, 2026-09-12). Worse than
    untidy: the chat has already scheduled the continuation for the reset (PR
    #1107), so In Progress is the one lane that hides the fact that nothing
    will happen until then.

    No clock in it, because there is nothing to be an echo OF: a usage-limit
    row is not a verdict the watcher stamped, it is the end of the turn stated
    in the transcript itself. The guard is the ordinary one — a message that
    claims to be running by its own state is believed, so a later turn (the
    comeback firing, a line typed after the reset) takes the vote straight
    back."""
    if any(_message_running(m) for m in messages):
        return False
    for message in reversed(messages):
        if _message_verdict(message) is None:
            continue
        return bool(message.get("limited"))
    return False


# --------------------------------------------------- what a run is waiting on
# A run parked on a card nobody has answered is invisible from every fact this
# module already reads. The transcript stops growing, the process stays alive,
# `busy_sessions` still holds the send — which is precisely the shape of a slow
# turn, and precisely why an unattended session gets stuck for hours (Akshil,
# 2026-09-03: "when a task is waiting for approval it should give a notification
# and indicator in task needs attention").
#
# The one place the fact is written down is the RUN DIR: `perm/<id>.req.json`
# with no `.res.json` beside it (agent.py `_permissions`). So the listing looks
# there — once per listing, over the runs tree, rather than once per row: the
# scan is `os.listdir` plus a couple of small reads per live run, and doing it
# per row would re-read every run dir once for every task on the machine.
#
# READ ONLY, and through the sanctioned seam. agent.py is a TEMPLATE, outside the
# package's import graph by design (SPEC PY-15), and `claude_spawn.load_agent()`
# is how in-process readers reach it — canvases.py's `_agent_module` is the same
# door for the same reason. Nothing here writes a decision: answering a card is
# the chat's job, and a listing that could deny one would be a poll with a
# verdict in it.

# How many run dirs one scan reads, and the walk itself, are both
# `project_queue.scan_runs` — ONE bounded pass over the tree, shared with the
# holder derivation. There used to be two of them, and a listing paid for both:
# the same 120 directories opened twice for one /api/tasks, which is exactly the
# cost the bound was there to avoid. See `project_queue.RUN_SCAN_LIMIT` (why the
# tail is cut at all) and `project_queue.SCAN_TTL` (why one walk answers both).

def _agent_module():
    """The chat backend's agent module, or None if it will not import.

    `project_queue.agent_module()` — THE one instance
    (`fused_render.claude_agent.agent_module()`) behind the one failure cache.
    Kept as a name HERE rather than called through at each use because two
    things depend on it being one: the listing degrades to "nothing is parked"
    when it answers None, and the router's own suite replaces exactly this name
    with a stand-in.

    ONE COPY, not two. This function and the queue's were the same twenty lines
    with different log lines, and two caches over one load meant a machine whose
    agent will not import paid for the discovery twice and could answer
    differently on the two paths — the listing saying nothing is parked while the
    queue said every folder is free.
    """
    return project_queue.agent_module()


def _run_sessions(agent, run_dir: str, meta: dict) -> set:
    """Every session id this run answers to — `project_queue.run_sessions`.

    BOTH SPELLINGS, for the reason `agent._live_run` spells out and that module
    documents at length: a run knows the session it RESUMED and the one the CLI
    minted for it, and either can be the id a task row carries. The parked scan
    below and the holder derivation next door have to agree about which sessions
    a run answers to, or a run could be parked for one of them and holding a
    folder for the other.
    """
    return project_queue.run_sessions(agent, run_dir, meta)


def _attention_of(agent, perm: dict) -> dict:
    """One unanswered request, as the row's `attention` — tool, and one line.

    The line is the same one the chat's own status line prints for a tool call
    (`agent._tool_detail`), so the List row and the transcript describe the same
    call in the same words. A QUESTION card has no tool call to describe — the
    model is asking the user something — so the question itself is the line;
    without it the row would say "AskUserQuestion" and nothing else, which names
    the machinery rather than the ask.
    """
    tool = str(perm.get("tool") or "")
    inp = perm.get("input") if isinstance(perm.get("input"), dict) else {}
    summary = ""
    if tool == getattr(agent, "CANVAS_OPEN_TOOL", None):
        # The open-canvas ask (D1471) is not a tool the user knows: the line
        # alone ("Open demo to take a screenshot") says what it waits on.
        return {"tool": "", "summary": agent._tool_detail(tool, inp)}
    if tool == getattr(agent, "SECRET_TOOL", None):
        # A secret ask is not a tool call either: "Needs sudo password".
        return {"tool": "", "summary": agent._tool_detail(tool, inp)}
    if tool == getattr(agent, "ANSWERABLE_TOOL", "AskUserQuestion"):
        questions = inp.get("questions")
        if isinstance(questions, list) and questions:
            first = questions[0]
            if isinstance(first, dict):
                summary = " ".join(str(first.get("question") or "").split())
        if len(summary) > 80:
            summary = summary[:77] + "…"
    else:
        try:
            summary = agent._tool_detail(tool, inp)
        except Exception:  # noqa: BLE001 — a summary we cannot make is ""
            summary = ""
    return {"tool": tool, "summary": summary}


def _parked_runs() -> dict:
    """The parked half of `_hosted_runs` — kept as its own name for the callers
    and tests that only ever ask what a run is waiting on."""
    return _hosted_runs()[0]


# run_dir -> (bytes of out.jsonl already parsed, the background list as
# `((task_id, description), ...)`, empty when nothing is held).
# See `_holding_background`. Unlocked on purpose: two listing builds racing on
# one run parse the same append-only bytes to the same answer, so the worst a
# lost update costs is one re-read.
_bg_memo: dict[str, tuple] = {}


#: The most background jobs one row names (`background_jobs.jobs`).
_BG_JOBS_CAP = 20
#: How far back a COLD read (offset 0: first sight of a run, after a server
#: restart, or after the run left the scan window) starts from the end of a
#: long `out.jsonl`. A background Agent streams rows for hours, and only the
#: newest `background_tasks_changed` row matters — the CLI re-sends its whole
#: list on every change, so the last one in a 16 MB tail is the answer unless a
#: single job has streamed more than that since the last change.
_BG_COLD_TAIL = 16 * 1024 * 1024


def _bg_pending_since(path: str, offset: int, jobs: tuple) -> tuple:
    """`(new offset, jobs)` after parsing `path` from `offset` on — `jobs` the
    CLI's background list as `((task_id, description, is_subagent), ...)`, ()
    for none. `is_subagent` is the CLI's `task_type == "local_agent"` — a
    background Agent, as against a Bash, a Monitor or a workflow.

    INCREMENTAL, because a background Agent streams rows into `out.jsonl` for
    as long as it runs and `agent._turn_state` re-parses the whole file: only
    the bytes past `offset` are read, line by line (never the file into
    memory), and only whole lines count — a half-written last line is left for
    the next read. The rule is `_turn_state`'s own: the newest top-level
    `system/background_tasks_changed` row's `tasks` list, non-empty. A file
    shorter than `offset` was replaced, and is read from the top."""
    size = os.path.getsize(path)
    if size < offset:
        offset, jobs = 0, ()
    if size == offset:
        return offset, jobs  # nothing new: one stat, no open
    partial = False
    if offset == 0 and size > _BG_COLD_TAIL:
        offset, partial = size - _BG_COLD_TAIL, True
    with open(path, "rb") as fh:
        fh.seek(offset)
        if partial:
            # Mid-line after the seek: drop up to the first newline so only
            # whole rows are parsed.
            offset += len(fh.readline())
        for line in fh:
            if not line.endswith(b"\n"):
                break
            offset += len(line)
            if b"background_tasks_changed" not in line:
                continue
            try:
                row = json.loads(line)
            except ValueError:
                continue
            if (not isinstance(row, dict) or row.get("parent_tool_use_id")
                    or row.get("type") != "system"
                    or row.get("subtype") != "background_tasks_changed"):
                continue
            arr = row.get("tasks")
            if isinstance(arr, list):
                # Capped: the row's badge names a handful, and a list this
                # long is not one a row could print anyway.
                jobs = tuple(
                    (str(x["task_id"])[:200],
                     str(x.get("description") or "")[:200],
                     x.get("task_type") == "local_agent")
                    for x in arr
                    if isinstance(x, dict) and x.get("task_id"))[:_BG_JOBS_CAP]
    return offset, jobs


def _holding_background(agent, run_dir: str, sessions) -> tuple | None:
    """`(out.jsonl offset parsed, jobs)` when this run's session host AND its
    `claude` are alive and the CLI is still holding background work — a
    `run_in_background` Bash, a background Agent, a Monitor — else None.

    The host's own rule: `session_host._reap_loop` stays up while the newest
    `background_tasks_changed` row lists something, and the CLI wakes the model
    when that work notifies. Every other liveness source has already said "not
    running" by then — the registry row is idle, the transcript tail is a
    finished reply — so this is the only place the fact exists.

    TWO LIVENESS CHECKS, cheapest first, and a dead run never counts — that is
    what keeps a stale `background_tasks_changed` row from captioning a row for
    ever. `_host_alive` is one small file (absent on almost every run in the
    window), but it is a bare pid probe on a file that survives a reboot or a
    SIGKILL, and an unrelated process can own that pid. So the CLI has to
    vouch too: one of this run's sessions is held in Claude Code's live
    registry BY THIS RUN'S OWN `claude` (`run_dir/pid`,
    `tasks_watch.session_has_pid`; the registry drops dead pids). Only then is
    `out.jsonl` read, incrementally (`_bg_pending_since`, `_bg_memo`).

    Best-effort: an agent without these probes (a stand-in), or a run that will
    not read, is not holding anything."""
    try:
        if not agent._host_alive(run_dir):
            return None
        with open(os.path.join(run_dir, "pid"), encoding="utf-8") as fh:
            pid = fh.read().strip()
        if not pid or not any(tasks_watch.session_has_pid(sid, pid)
                              for sid in sessions):
            return None
        offset, jobs = _bg_memo.get(run_dir, (0, ()))
        offset, jobs = _bg_pending_since(
            os.path.join(run_dir, "out.jsonl"), offset, jobs)
        _bg_memo[run_dir] = (offset, jobs)
    except Exception:  # noqa: BLE001 — a probe we cannot run holds nothing
        return None
    return (offset, jobs) if jobs else None


def _hosted_runs() -> tuple[dict, dict]:
    """`(parked, pending)` off ONE walk of the runs tree.

    `pending` is `session id -> (run_dir, out.jsonl size, jobs)` for every
    session id of every run whose live host is holding background work
    (`_holding_background`) — the row's `background_jobs` badge. A session
    is in it if ANY of its runs in the window is holding work (an older run's
    host keeping a dev server up is still that conversation's background job);
    when several are, the newest one's run dir is the one recorded, which is
    the one the watcher stats. One walk for both because the walk is the
    expensive part.

    `parked` is `session id -> {reason, tool, summary}` for every LIVE run
    parked on a card nobody has answered. Empty when nothing is waiting, which
    is the ordinary case and the cheap one.

    Three conditions, and all three are load-bearing:

    * **Unanswered.** `_permissions` returns the whole list — answered cards
      included, so a re-attaching frame can rebuild them — and a run whose cards
      were all answered minutes ago is a run that is simply working. Only a
      request with no `decision` is somebody being waited on.
    * **Alive.** A dead process cannot be unblocked, and its last card sits in
      the run dir for ever. A needs-attention row for it would be a lane that
      only ever fills up, with an Open button onto a conversation nobody can
      answer.
    * **Oldest first.** `_permissions` sorts by file name, which is the order the
      requests were raised, so the FIRST unanswered one is the one the run is
      actually blocked on. A later card can exist (a sub-agent's), and reporting
      it would describe a question the user is not being asked yet.

    AND A FOURTH, ONLY WITH THE PROJECT QUEUE ON: **nobody is being waited on if
    the user has already answered.** A card answered while the folder was busy
    leaves no `.res.json` in the run dir — the decision is held
    (`queue_manager.held_answer`) and written when the folder frees — so the
    request still reads as unanswered here. Reporting it would make the row
    `needs_attention`, which sits above `queued` in `_status` and would put
    "Answer queued — runs next" permanently out of reach: the one row the whole
    held-answer path exists to paint could never be painted. The user has
    answered; what the task is waiting on is the folder, which is what `queued`
    says.

    One walk of the runs tree, shared with the manager's `blocked` check
    (`project_queue.scan_runs`) — the `meta.json` and the session ids come back
    already read, and only the pid is touched here.

    AND ONE `_permissions` PER RUN, shared with it too. Both readers ask the
    same run the same question on the same listing — this one what it is parked
    ON, the manager's `blocked` check whether it is parked at all — and the
    answer is a directory listing plus a file per card.
    `project_queue.run_permissions` reads it once
    onto the scanned record, which lives exactly as long as the walk does
    (round-2 review, 2026-09-12).

    Best-effort throughout: a run dir that will not read costs that run's news,
    never the listing.
    """
    agent = _agent_module()
    if agent is None:
        return {}, {}
    out: dict = {}
    pending: dict = {}
    scanned = set()
    for run in project_queue.scan_runs(agent):
        run_dir = run["run_dir"]
        scanned.add(run_dir)
        holding = _holding_background(agent, run_dir, run["sessions"])
        if holding is not None:
            for session_id in run["sessions"]:
                pending.setdefault(session_id, (run_dir, *holding))
        held = _held_requests(run)
        perms = project_queue.run_permissions(agent, run)
        waiting = [p for p in perms
                   if not p.get("decision")
                   and str(p.get("id") or "") not in held]
        if not waiting:
            continue
        # Liveness LAST: it is the only check that touches a pid, and the one
        # above has already thrown out every run that is not waiting on anybody.
        if not project_queue.run_alive(agent, run_dir):
            continue
        perm = waiting[0]
        news = _attention_of(agent, perm)
        reason = ("question"
                  if perm.get("tool") == getattr(agent, "ANSWERABLE_TOOL",
                                                 "AskUserQuestion")
                  else "permission")
        for session_id in run["sessions"]:
            # NEWEST RUN WINS: `scan_runs` answers newest-first and run ids lead
            # with a timestamp, so the first answer for a session is its most
            # recent run. A resumed conversation can have several runs in the
            # tree and only the newest is the one on screen.
            # …and WHICH run, so a door that has to stop it (`_stop_parked_run`)
            # ends exactly the run this scan proved parked — not whatever
            # `_live_run` would answer a moment later.
            out.setdefault(session_id, dict(news, reason=reason,
                                            run_id=os.path.basename(run_dir)))
    # Out of the window, out of the memo: one tuple per run dir ever seen
    # would otherwise grow for the life of the server.
    for run_dir in [d for d in list(_bg_memo) if d not in scanned]:
        _bg_memo.pop(run_dir, None)
    return out, pending


# run_dir -> ((out.jsonl size, mtime_ns), the turn is still open). The tail
# read `_out_turn_open` memoizes; a dead run's file never changes again, so
# one read per run is the whole cost. Pruned against the scan like `_bg_memo`.
_dead_memo: dict[str, tuple] = {}

# How far back `_out_turn_open` reads a run's out.jsonl. A turn's closing rows
# (`result`, then the host's `command_lifecycle`) are small, and a tail this
# long reaches past any `stream_event` burst the CLI writes before them.
_DEAD_TAIL_BYTES = 64 * 1024


def _out_turn_open(run_dir: str) -> bool:
    """Does this run's `out.jsonl` end MID-TURN — is the newest row of the
    conversation's own shape (a prompt echo, an assistant row) not followed by
    the `result` row that closes every `claude -p` turn?

    The transcript cannot answer this: a turn that was open when its process
    died stays open in the file for ever, and the interrupt marker that
    closes a stopped one is written by the CLI, not by a kill. The run dir's
    own log is the one place the END of a turn is written by the process
    that ended it. Read like `_poll`'s `saw_result` (agent.py), reduced to
    the one question: top-level rows only (a subagent's `parent_tool_use_id`
    rows are its own conversation), the newest `result` / `assistant` /
    `user` / `system:init` decides, and `result` is the only closed answer.
    A run with no log at all, or an empty one, is a prompt that went out and
    was never even echoed back — open."""
    path = os.path.join(run_dir, "out.jsonl")
    try:
        st = os.stat(path)
    except OSError:
        return True
    stamp = (st.st_size, st.st_mtime_ns)
    memo = _dead_memo.get(run_dir)
    if memo is not None and memo[0] == stamp:
        return memo[1]
    # NO VERDICT IN THE WINDOW IS "CANNOT TELL", NOT "DEAD": a file bigger
    # than the window whose closing rows sit past it (one enormous final
    # reply) must not read as a crash. Only a log small enough to have been
    # read whole, with nothing decisive in it, is a prompt nothing answered.
    open_turn = st.st_size <= _DEAD_TAIL_BYTES
    try:
        with open(path, "rb") as fh:
            fh.seek(max(0, st.st_size - _DEAD_TAIL_BYTES))
            chunk = fh.read().decode("utf-8", "replace")
        lines = [ln for ln in chunk.split("\n") if ln.strip()]
        if st.st_size > _DEAD_TAIL_BYTES and lines:
            lines = lines[1:]  # the partial first line from the mid-file seek
        for line in reversed(lines):
            try:
                row = json.loads(line)
            except ValueError:
                continue
            if not isinstance(row, dict) or row.get("parent_tool_use_id"):
                continue
            kind = row.get("type")
            if kind in ("result", "assistant", "user") or (
                    kind == "system" and row.get("subtype") == "init"):
                open_turn = kind != "result"
                break
    except OSError:
        open_turn = False
    _dead_memo[run_dir] = (stamp, open_turn)
    return open_turn


def _pid_gone(run_dir: str) -> bool:
    """Is the process this run's `pid` file names GONE — for certain? No file
    (a run still spawning, or one that never got that far) is not gone, and
    neither is a probe that cannot answer: `EPERM` is a live process owned by
    somebody else, and any other failure is "cannot tell", which must never
    read as dead (the one direction a wrong answer here costs a user a red
    row)."""
    try:
        with open(os.path.join(run_dir, "pid"), encoding="utf-8") as fh:
            pid = int(fh.read().strip())
    except (OSError, ValueError):
        return False
    if pid <= 0:
        return False
    # `probe_pid`, never a bare `os.kill(pid, 0)`: on Windows signal 0 is
    # CTRL_C_EVENT, so a listing lap would be interrupting the very process
    # it asked about (Bugbot, PR #2063). The shared probe raises
    # `ProcessLookupError` for a process that is gone on every platform, and
    # returns — or raises something else — for one that exists or cannot be
    # asked about.
    try:
        _platform.probe_pid(pid)
    except ProcessLookupError:
        return True
    except Exception:  # noqa: BLE001 — EPERM, a Windows handle error: alive
        return False
    return False


# How long a stop marker vouches for a dead run past the log's last write.
# `_cancel` writes `cancelled` and then interrupts; a kill that follows lands
# within this. A run stopped once, CONTINUED (the log written again, later),
# and then killed is not stopped — see `_stopped`.
_STOP_MARKER_SLACK_SEC = 5.0


def _stopped(run_dir: str) -> bool:
    """Did the Stop button end this run — a `cancelled` marker at least as new
    as the log's last write? `_cancelled_marker_state` (agent.py) retires the
    marker against a poll cursor this reader does not have; the mtimes carry
    the same fact: a marker older than the newest row is one a later turn
    outlived."""
    marker = os.path.join(run_dir, "cancelled")
    try:
        marked_at = os.path.getmtime(marker)
    except OSError:
        return False
    try:
        written_at = os.path.getmtime(os.path.join(run_dir, "out.jsonl"))
    except OSError:
        return True
    return marked_at + _STOP_MARKER_SLACK_SEC >= written_at


def _dead_turns() -> frozenset:
    """Every session whose NEWEST run died mid-turn: the run's `claude` is gone
    (`_pid_gone` — a `pid` file naming a dead process; a run still spawning
    has none and is not this), its `out.jsonl` never reached `result`
    (`_out_turn_open`), and nobody stopped it (`_stopped`; a stopped turn is
    `done`, not broken). The host killed with the app, a `kill -9`, an OOM:
    each leaves exactly this on disk and nothing else — no `exited` event
    (the host is what would have posted it), no error row in the transcript
    (the CLI is what would have written it).

    NEWEST RUN ONLY, per session: `scan_runs` is newest-first, so the first
    run naming a session is the one its last turn ran in; an older run that
    died is history the turns after it have overtaken. `_dead_turn` applies
    it only to a newest prompt with NO reply on file — a prompt answered
    since (a terminal resume, a later run under another id) is answered,
    whatever the old run dir says.

    ASKED LAZILY: `_dead_turn` reaches this only for a row that is not live
    and whose newest prompt nobody answered, which in the steady state is no
    row at all — so the ordinary listing lap never walks the runs tree for
    it. The walk itself is `scan_runs`' memoized one (one second), the tail
    read is memoized on the file's size and mtime, and the pid probe — one
    `kill(pid, 0)` for the newest run of each session in the window — is the
    whole per-call cost; no memo of its own, because a probe is cheaper than
    a stale "nobody" over a run that died a moment ago. NEVER RAISES: a
    reader that cannot answer answers "nobody", and the row keeps the status
    it had — a 500 over the whole listing for one unreadable run dir is the
    wrong trade."""
    dead: set[str] = set()
    try:
        agent = _agent_module()
        if agent is not None:
            seen: set[str] = set()
            scanned: set[str] = set()
            for run in project_queue.scan_runs(agent):
                run_dir = run["run_dir"]
                scanned.add(run_dir)
                sessions = [s for s in run["sessions"] if s and s not in seen]
                if not sessions:
                    continue
                seen.update(sessions)
                if not _pid_gone(run_dir) or _stopped(run_dir):
                    continue
                if _out_turn_open(run_dir):
                    dead.update(sessions)
            for run_dir in [d for d in list(_dead_memo) if d not in scanned]:
                _dead_memo.pop(run_dir, None)
    except Exception:  # noqa: BLE001 — see the docstring: never over the listing
        logger.exception("tasks: dead-run scan failed; no row is marked dead")
        dead = set()
    return frozenset(dead)


def _dead_turn(prompts: list[dict], session_id: str, live: bool) -> bool:
    """Is this task's newest prompt the one its dead run never finished? Both
    halves, for the reason `_dead_turns` gives: the newest prompt has no reply
    on file — `_mark_fate` stamps `failed` (True or False) on a prompt the
    moment a reply lands, so its absence is "nothing ever answered this" —
    AND the session's newest run died mid-turn. The cheap half first, and a
    live session never asks: that is what keeps the runs walk off the
    ordinary lap (`_dead_turns`)."""
    if live or not session_id or not prompts:
        return False
    if prompts[-1].get("failed") is not None:
        return False
    return session_id in _dead_turns()


def _background_jobs(held: tuple | None) -> dict | None:
    """The row's `background_jobs` off one `_hosted_runs` pending entry
    (`(run_dir, offset, jobs)`), or None when nothing is held.

    `run_id` is the run dir's own name — the id the agent's `task_stop` takes
    beside a job's `id` — so the row's Stop needs no second lookup. `title` is
    the CLI's own description of the job ("" when it sent none). `agent` is
    True for a background subagent (`_bg_pending_since`)."""
    if not held or not held[2]:
        return None
    run_dir, _offset, jobs = held
    return {"count": len(jobs), "run_id": os.path.basename(run_dir),
            "jobs": [{"id": tid, "title": title, "agent": agent}
                     for tid, title, agent in jobs]}


def _held_requests(run: dict) -> set:
    """`{request id}` on THIS run the user has already answered — decisions the
    queue manager is holding until the folder frees
    (`queue_manager.held_answer`).

    Empty with the flag off, and empty on the ordinary machine where nothing has
    been held. See `_parked_runs`'s fourth condition for why an
    answered-but-undelivered card must not read as waiting on anybody.

    ASKED PER RUN, not once for the whole tree (PR 2, 2026-09-17). The manager
    files an answer under the TASK KEY it belongs to — the same key the listing
    keys a row by — rather than in a flat list of decisions, so the question
    this asks is "has any session of this run got one held, and is it against
    this very run". The run id has to match: a held answer names the run it was
    raised against, and replaying it into a later run of the same conversation
    would be a verdict about a question nobody asked.

    Best-effort like everything else on this walk: a manager that cannot answer
    costs the held-answer refinement, never the listing."""
    if not project_queue.enabled():
        return set()
    try:
        manager = queue_manager.peek()
        if manager is None:
            return set()
        run_id = str(run.get("run_id") or "")
        out = set()
        for session_id in run.get("sessions") or ():
            answer = manager.held_answer(session_id) or {}
            if str(answer.get("run_id") or "") != run_id:
                continue
            request_id = str(answer.get("request_id") or "")
            if request_id:
                out.add(request_id)
        return out
    except Exception:  # noqa: BLE001 — an unreadable index holds nothing
        return set()


# ------------------------------------------------------------------ the queue
# ONE TASK IN PROGRESS PER FOLDER (`project_queue`, flag `project_queue_enabled`).
# A task whose work is due into a working tree another task is holding does not
# run and does not fail — it WAITS, and `queued` is the word for that. Everything
# under this heading is the listing's half of that rule: reading who is waiting,
# where they stand in the line, and who is in front of them. NOTHING HERE
# DECIDES ANY OF IT any more (PR 2, 2026-09-17) — the order and the owner are
# `fused_render/queue_manager.py`, one event-driven index, and this end reads it
# the way `busy` and `parked` beside it read theirs.
#
# Read once per listing and handed to `_row`, for the reason every other join on
# this page is: it is a fact about every OTHER task on the machine, and asking
# it per row would pay for it once per task.


def _queue_lines(tasks: dict[str, dict], now: float,
                 by_id: dict | None = None) -> dict[str, dict]:
    """`task key -> {"key", "position", "ahead_key", "ahead", "priority"}` for
    every task WAITING on a folder somebody else is holding. Empty with the flag
    off, which is the ordinary case and the cheap one.

    THE LINE IS NOT DERIVED HERE ANY MORE (PR 2, 2026-09-17). Where a task
    stands is the queue manager's index — an event-driven pointer table, one
    line per folder, position = array index — and this READS it
    (`queue_manager.positions()`). The stamp-ranked pass that used to live here
    rebuilt the order out of the scheduler's store and the held-answer store on
    every listing, which is exactly the derivation the manager replaces: two
    readers of one order is how a line gets printed one way and run another.

    THE SHAPE IS UNCHANGED, deliberately: `_row` reads these five fields and
    `_name_ahead` fills the other four, so the listing and the client below it
    never learn where the order came from.

    `ahead_key` IS THE TASK DIRECTLY IN FRONT OF THIS ONE, not always the holder
    (Akshil, 2026-09-12) — the manager answers it per item: position 1 behind
    the folder's owner, position n behind position n - 1, with held answers
    stepped over rather than named. "Behind TASK-041" on every card in a line of
    four said the same thing four times.

    `ahead` is the number a reader sees, `ahead_title` the name, and
    `ahead_session` / `ahead_target` the pair a reader CLICKS (tasks-lib
    `taskHref`) — all four filled in by `_name_ahead`, which needs the listing's
    own allocation pass and therefore cannot happen here.

    `tasks`, `now` and `by_id` are the caller's collection, clock and entry map.
    Nothing here needs them now that the order is read rather than computed;
    they stay in the signature because every caller already holds them and the
    flag-off road (which answers `{}` above) is untouched until PR 3.
    """
    lines: dict[str, dict] = {}
    if project_queue.enabled():
        # `peek`, NEVER `get`: a listing must not be the thing that builds the
        # manager. The build reconciles, and reconciling pumps — so the first GET
        # in a fresh process would claim the head of every line and rekey the very
        # rows it was asked to draw. Nothing has queued anything yet in that
        # process, and `{}` is the true answer (see `queue_manager.peek`).
        manager = queue_manager.peek()
        if manager is not None:
            lines = {task_key: _queue_row(place)
                     for task_key, place in manager.positions().items()}
    return _with_cap_waiters(lines, by_id)


def _with_cap_waiters(lines: dict[str, dict], by_id: dict | None) -> dict[str, dict]:
    """Add the tasks the session cap (`session_cap`) is holding back, filed
    behind each other by due time, in the same shape the manager's rows have.
    Independent of the project-queue flag; a key already in `lines` keeps the
    manager's answer. Costs one directory scan, and only when a cap is set."""
    if not by_id or session_cap.cap() <= 0:
        return lines
    from datetime import datetime, timezone

    waiting = session_cap.waiting(list(by_id.values()),
                                  datetime.now(timezone.utc))
    ahead = ""
    out = dict(lines)
    position = 0
    for key in waiting:
        if key in lines:
            continue
        position += 1
        out[key] = _queue_row({"key": key, "position": position,
                               "ahead_key": ahead, "ahead_names": [ahead] if ahead else []})
        ahead = key
    return out


def _queue_row(place: dict) -> dict:
    """One slot in the shape `_row` reads: the manager's answer, plus the four
    naming fields `_name_ahead` fills in afterwards.

    ONE CONSTRUCTOR FOR BOTH READERS — the listing (`_queue_lines`) and the
    endpoints that have just moved a line and have to redraw it
    (`_queue_place`) — so a row and the reply about that row cannot carry
    different fields. Every value is coerced here rather than trusted, because
    the manager's index is a file on disk and a half-written slot must cost a
    "not queued", never a broken listing.

    `priority` IS A FACT ABOUT THE HEAD OF THE LINE, NOT ABOUT THE GESTURE
    (Akshil, 2026-09-16): the manager sets it only for the item standing first
    that got there by a skip or an answer, so a promoted task outranked by a
    newer press reads "2nd in line" and keeps the button that would make it
    first.
    """
    raw_names = place.get("ahead_names")
    names = ([str(name) for name in raw_names if str(name)]
             if isinstance(raw_names, list) else [])
    return {
        "key": str(place.get("key") or ""),
        "position": int(place.get("position") or 0),
        "ahead_key": str(place.get("ahead_key") or ""),
        # EVERY NAME THE THING IN FRONT MIGHT BE FILED UNDER, best first
        # (`queue_manager._page_names`). `ahead_key` is the one to print and is
        # unchanged; this is the list `_name_ahead` LOOKS UP with, because the
        # index and the listing key one chat off different facts — an owner
        # still filed under its run id, a dispatched message whose row has
        # already rekeyed onto its session — and the row read "1st in line" with
        # nothing behind it for exactly as long as the two disagreed. Coerced
        # element by element for the same reason every field here is: the index
        # is a file on disk.
        "ahead_names": names,
        "ahead": "",
        "ahead_title": "",
        # "Behind TASK-041" is a sentence the reader wants to FOLLOW, and the
        # chat in front is one link away: the same two fields every other thread
        # link in this app is built from. "" for a holder nothing can name — a
        # run that has not published its session yet — and the client then
        # prints the words without the link rather than offering a click that
        # goes nowhere.
        "ahead_session": "",
        "ahead_target": "",
        "priority": bool(place.get("priority")),
    }


def _name_ahead(queue: dict[str, dict], numbers: dict[str, str],
                tasks: dict[str, dict]) -> None:
    """Fill each queued task's `ahead`, `ahead_title`, `ahead_session` and
    `ahead_target` — the number and the name of the task in front, which is the
    only way a reader ever refers to one ("behind TASK-041 · Nightly deploy"),
    and the pair that opens its conversation.

    `numbers` is the listing's own allocation pass where there is one, because
    that is the map that has just MINTED a number for a task seeing its first
    listing. The stored table answers for everybody else — the holder of a folder
    is very often outside a narrowed `/api/tasks/changes` answer, and a chip that
    said "behind " with nothing after it would be worse than saying nothing.
    Read once, and only when something is actually missing.

    A holder the collection does not contain (a terminal `claude` the app never
    started, a session erased between the scan and here) leaves both fields "",
    and the client says "behind a run in this folder". Naming half of it would be
    worse than naming none: a number with no title reads as a row the user can
    click through to, and there would be nothing there.

    The LINK is the same answer read one field further on. `ahead_session` and
    `ahead_target` are `tasks-lib.taskHref`'s two arguments, taken off the same
    collected task as the title so the three cannot describe different rows, and
    both "" for a holder that has not got a session yet (a `starting` run, a
    claimed message the scheduler has not spawned) — there is no conversation to
    open until one exists, and `taskHref` itself answers null for exactly that.
    """
    aliases: dict[str, str] | None = None
    picks: list[tuple[dict, str]] = []
    for q in queue.values():
        names = [name for name in (q["ahead_key"], *(q.get("ahead_names") or []))
                 if name]
        if not names:
            continue
        # THE FIRST NAME THAT HITS A ROW, and the printed key only as the
        # fallback. A direct hit first, because a name that IS a listing key
        # needs no index built for it.
        chosen = next((name for name in names if name in tasks), "")
        if not chosen:
            if aliases is None:
                aliases = _ahead_aliases(tasks)
            chosen = next((aliases[name] for name in names if name in aliases), "")
        picks.append((q, chosen or q["ahead_key"]))
    wanted = {key for _q, key in picks if key}
    if not wanted:
        return
    stored = tasks_store.task_ids() if wanted - set(numbers) else {}
    facts = {key: _ahead_facts(tasks, key) for key in wanted}
    for q, key in picks:
        if not key:
            continue
        number = numbers.get(key) or ""
        if not number:
            record = stored.get(key) or {}
            if record.get("n"):
                number = tasks_store.format_task_id(record["n"])
        fact = facts.get(key) or _NO_AHEAD
        q["ahead"] = number
        q["ahead_title"] = fact["title"]
        q["ahead_session"] = fact["session"]
        q["ahead_target"] = fact["target"]


_NO_AHEAD = {"title": "", "session": "", "target": ""}


def _ahead_aliases(tasks: dict[str, dict]) -> dict[str, str]:
    """`other name -> the key the listing filed that chat under`, for the names
    a row is NOT keyed by: its session id and its `pending:<entry>` keys.

    THE INDEX AND THE LISTING NAME ONE CHAT DIFFERENTLY, and this is the join
    between them. The queue manager holds whatever it knew when the turn started
    — a run id for a chat that had no session yet, `pending:<entry>` for a
    message the pump dispatched — while the listing rekeys onto the session the
    moment one exists (`_entry_key` → `_entry_session`). So "behind TASK-x" was
    simply missing whenever the holder's stored name was not the name its row
    now has, which is every brand-new chat's first queued follower and every
    queue-dispatched leader in the seconds before its session is stamped.

    Built only when a direct lookup misses (`_name_ahead`), because the ordinary
    listing is one where every holder is filed under the name it is drawn
    under and there is nothing to translate. `setdefault`, so a row that IS
    keyed by a name keeps it: the direct hit is always the better answer."""
    out: dict[str, str] = {}
    for key, task in tasks.items():
        session = str(task.get("session_id") or "")
        if session and session != key:
            out.setdefault(session, key)
        # A pending message's entry is the one name of it that never moves, and
        # it reads off the collection (`entries`) or off a built row
        # (`messages`) — this is called with both.
        ids = [str(entry.get("id") or "") for entry in (task.get("entries") or ())]
        ids += [str(msg.get("entry_id") or "")
                for msg in (task.get("messages") or ())]
        for entry_id in ids:
            if entry_id:
                out.setdefault(tasks_store.pending_key(entry_id), key)
    return out


def _ahead_facts(tasks: dict[str, dict], key: str) -> dict:
    """One task's `{"title", "session", "target"}` — everything the queue's
    surfaces say about the row in FRONT, for a caller that has the collection
    but not the rows.

    The surfaces print who is ahead ("behind TASK-041 · Nightly deploy") and
    open it, and the task ahead is by definition another row — often one a
    narrowed answer was never asked about. The title is built from the same
    three-source precedence the listing uses (`_title`), off the same cached
    transcript head, so the two cannot name one task differently; the session
    and the target are `_place`'s own answers, which is what the row itself
    carries. `_NO_AHEAD` for a task that is not collected, which is the honest
    answer and what every caller prints as nothing at all."""
    task = tasks.get(key)
    if task is None:
        return _NO_AHEAD
    try:
        _place(task)
        record = _scan(task["path"]) if task["path"] else None
        title, _source = _title(task, record, task["first_prompt"],
                                tasks_store.session_title(
                                    tasks_store.settings_state(),
                                    task["session_id"]))
        return {"title": title,
                # A `pending:<entry>` row has no session and therefore no chat
                # to open: "" here is the same absence `taskHref` refuses on.
                "session": str(task["session_id"] or ""),
                "target": canonical_fs_path(task["target"] or task["project"])}
    except (OSError, ValueError, KeyError, TypeError):
        return _NO_AHEAD


def _ahead_name(tasks: dict[str, dict], key: str) -> dict:
    """`{"ahead", "ahead_title", "ahead_session", "ahead_target"}` for the task
    holding a folder — the four fields every queue answer carries, resolved in
    one place so the three endpoints and the row cannot disagree about who is in
    front or where the click goes."""
    if not key:
        return {"ahead": "", "ahead_title": "",
                "ahead_session": "", "ahead_target": ""}
    queue = {"": {"ahead_key": key, "ahead": "", "ahead_title": "",
                  "ahead_session": "", "ahead_target": ""}}
    _name_ahead(queue, {}, tasks)
    answer = queue[""]
    return {field: answer[field] for field in
            ("ahead", "ahead_title", "ahead_session", "ahead_target")}


def queue_ahead_of(key: str, tasks: dict[str, dict] | None = None) -> dict:
    """`{"ahead", "ahead_title", "ahead_session", "ahead_target"}` for one task
    key, collecting for itself.

    The seam the schedule router reads: `POST /api/schedule/run-now` can be
    answered "queued", and the sentence it owes the user names the task in front
    — which is a Tasks-page fact (the numbering, the title precedence) and lives
    here, not beside the scheduler's store.

    `tasks` is that collection where the caller already holds one. Run-now needs
    both halves of the queue answer — who is ahead and where this row stands —
    and collecting once for each meant two globs over every transcript on the
    machine for one reply (round-2 review, 2026-09-12)."""
    return _ahead_name(_collect() if tasks is None else tasks, key)


def _status(messages: list[dict], filed: bool, session_id: str, live: bool,
            busy: set[str], parked: bool = False, queued: bool = False) -> str:
    """The status a task sits in — ONE decision, made here, for every view.

    Derived from the MESSAGES, in this order, and the order is the whole model:

    0. **Running AND parked ⇒ Needs attention.** Above every other rule,
       including the queued one just below, because it is the same fact told
       at a finer grain: the run IS in flight, and it is in flight in the one
       way that never ends on its own — a permission card or a question card
       nobody has answered (`parked`, from `_parked_runs`). "In Progress" is a
       true sentence about it and a useless one: it is the sentence a reader
       waits out, and this run will still be there tomorrow. The moment the
       card is answered the run is ordinary again and rule 2 (running) has it
       back, with nothing to undo — this reads the decision files on every
       poll rather than remembering a verdict.

       PARKED WITHOUT RUNNING IS NOT THIS. `parked` is only ever true for a
       process that is alive (see `_parked_runs`), and the `and` below is
       belt-and-braces for a task whose messages say nothing is going on: a
       needs-attention row nobody can answer any more would be a lane that only
       fills up.

       PARKED IS CHECKED ON ITS OWN, not only as a multiplier on rule 2: a
       hand-typed chat parked on a card fails both of rule 2's tests (the live
       registry reports `waiting`, not running, and the transcript has gone
       quiet), so gating on `_running_now`/`_message_running` first would file
       it `done` before parked ever got a look. `_parked_runs` already proves
       the process is alive — that is enough on its own.

    1. **Standing in the manager's line ⇒ Queued, ABOVE running.** One task in
       progress per folder (`project_queue`): this task has work that is DUE
       and cannot start because another task is holding the working tree it
       edits, or it has a card decision held for delivery when that tree
       frees. The caller decides it (`_queue_lines` → `queue_manager.positions`,
       one derivation per listing, the way `busy` and `parked` are) and hands
       the answer in, because it is a fact about every OTHER task on the
       machine and a function that sees one task's messages cannot reach it.

       ABOVE RULE 2 (running), moved there in the review round of 2026-09-18:
       an answered-blocked task the manager has just promoted to line[0] can
       still have a session that READS live — the registry row has not caught
       up, or the sender's mark has not expired — which is precisely what rule
       2 below is built to trust. The manager, not a stale transcript or
       registry read, is the source of truth for who is running a folder, and
       standing in its line is proof this task is NOT that folder's owner: the
       owner is never a member of `positions()` (`queue_manager.positions`
       walks each folder's `line`, never its `owner`), so `queued` can never
       be true for the task actually holding the folder — nothing further
       needs to check that here.

       ABOVE ARCHIVED too (an unlabelled corollary of the same move): the one
       shape that could read both filed and queued is a filing the thread has
       already overtaken, and by the time this is asked `filed` is already
       False for exactly that case (see `_revived`) — so the two checks do
       not actually compete and the order between them is inert. Above the
       speaker, because the speaker is the last thing that HAPPENED and this
       is the thing that is about to: a task that ran yesterday and has a
       message due into a busy folder today is waiting, not done.

       ONLY WITH THE FLAG ON. `_queue_lines` answers empty when
       `project_queue.enabled()` is false, so nothing here derives `queued` and
       the status is the one main computes.
    2. **Anything else running ⇒ In Progress.** Activity beats recency: a task whose
       newest message is next Tuesday's occurrence, with a run still going in
       it, is a task that is working. Three things say a run is happening and a
       task needs only one — a message of its own that is in flight
       (`_message_running`), a transcript that is live (or a sender's own mark
       that a turn just started, `tasks_watch.mark_running`, which `_live`
       folds in), and `schedule.busy_sessions`, the scheduler's record of a
       send it has not heard back from (see `_running_now`). They are
       independent because each is wrong on its own in a different direction:
       a turn thinking through a long tool call appends nothing for minutes and
       reads as not-live, and a session a human is typing into has no busy
       entry at all. The transcript's vote is withdrawn by the caller for exactly one
       case — the tail's freshness is the finished run's own closing records —
       see `_verdict_outvotes_live`.

       BACKGROUND WORK IS NOT RUNNING (Akshil, 2026-10-14). A reply that ended
       with a `run_in_background` Bash, a background Agent or a Monitor still
       going reads by its messages like any other finished turn — that work
       can be a dev server or a `tail -f` that never ends, and a row that
       could never leave In Progress would also never let anything waiting on
       `done` (a bot's build watch) fire. The row says it separately, as
       `background_jobs` (`_row`, off `_hosted_runs`).
    3. **Archived is a filing state.** The task the user put away is archived,
       and so is a task whose every message ended up filed (cancelling the last
       live message in a thread archives the task, without anybody having to say
       so twice). Rule 2 is above this on purpose: a run in flight when the task
       was filed keeps running and the card reads In Progress until it stops.
    4. **Otherwise the newest message that has something to say speaks** —
       `blocked` for a run that broke, `done` for one that ended. See `_speaker`.
    5. **Nothing said yet, but something COMING ⇒ Upcoming**, and that second
       half is the whole of it: the lane is what has not happened *yet*, so it
       needs a message still waiting to happen. A task with nothing coming and
       nothing to report is over, and `done` is where a spent session goes — see
       `_waiting`.

    What is NOT here any more is triage's other two words. A person cannot file
    a task as In Progress (the lane is Claude's output, and the Board no longer
    offers the drop) and cannot file one as Done (a run says that, not a
    reader) — so the stale-pin machinery that used to decide when an automatic
    `in_progress` had outlived its run is gone with the pin it guarded.

    FILING SOMETHING DOES NOT STOP IT (Akshil, 2026-08-18), which is rule 2
    standing above rule 3 and nothing more: Archive is a timeless decision and
    the record is never touched here, but while a turn is genuinely in flight a
    row that says `archived` is a lie the reader can watch. The moment the run
    ends the task drops back into Archive on the next poll.

    `filed` is the ANSWER, not the record: the caller has already asked whether
    the filing still stands (`_archive_record` and `_revived`), because a filing
    a new message has overtaken is dropped from disk rather than argued with on
    every poll. This function reads no triage of its own.
    """
    if parked:
        return "needs_attention"
    if queued:
        return "queued"
    if messages and (_running_now(session_id, live, busy)
                     or any(_message_running(m) for m in messages)):
        return "in_progress"
    if filed:
        return "archived"
    if messages and all(_message_archived(m, filed) for m in messages):
        return "archived"
    speaker = _speaker(messages, filed)
    if speaker is not None:
        return _message_verdict(speaker) or "done"
    return "upcoming" if _waiting(messages, filed) else "done"


def _failed(speaker: dict | None) -> bool:
    """Did the run this task is reading off break?

    Kept as its own field on the row as well as feeding `status` above, because
    the two can disagree in exactly one direction and the difference is worth
    keeping: a task that is archived, or live again, reads `status` as something
    other than `blocked` while this stays true. Anything that only wants "which
    column" should read `status`.

    It is also the other half of what the Blocked lane holds. The lane took the
    wider word on 2026-09-03 and now carries two different things — a run that
    broke and a run parked on a card — so the row has to say which; this flag
    and `blocked_reason` are how (see `_row`).

    THE THREE SPELLINGS OF A BROKEN RUN, and all three have to be here or the
    row contradicts itself (whole-stack review, PR1). `_message_verdict` reads
    `state == "error"` and, for a delivered message, `turn in ("unknown",
    "error")` as `blocked`; this used to read only the first two. So a chat turn
    whose last reply out of the transcript was an API failure (`_line_verdict`
    writes `turn: "error"`) filed under `blocked` with `failed: False` on the
    row, while `_row`'s `blocked_reason` — which falls back on the status — said
    `"failed"` in the same breath. One row, two answers: the ring stayed un-red
    and the caption said the run broke."""
    return speaker is not None and (
        speaker["state"] == "error" or speaker["turn"] in ("unknown", "error"))


# ----------------------------------------------------------------- the titles


# Must stay in step with `shortTitle` / `TITLE_MAX` in
# frontend/src/shell/NewJobModal.tsx, the rule the New task form uses to derive
# an entry's title from its message.
_FORM_TITLE_MAX = 60


def _form_short_title(line: str) -> str:
    if len(line) <= _FORM_TITLE_MAX:
        return line
    boundary = line[:_FORM_TITLE_MAX + 1].rfind(" ")
    return (line[:boundary] if boundary > 0
            else line[:_FORM_TITLE_MAX]).rstrip()


def _title(task: dict, rec: dict | None, first_prompt: str,
           custom: str = "") -> tuple[str, str]:
    """(title, where it came from). The precedence is §4's: a title the user
    typed over the task in the Tasks UI (`renamed`, the stored `custom_title`,
    passed in as `custom` so the caller's one settings read serves it), then
    what the user called it (`user`: a name the entry carries that is NOT just
    the first line of its own message), then Claude Code's own one-liner for the session (`ai`), then
    the first line of the first message. No summarisation call anywhere — the
    title we want is already written into the transcript once per turn.

    FIVE sources, because the last step has three and they are not equally
    trustworthy:

    * `message` — the session's own first prompt, read out of the transcript
      (`tasks_store.head`). This is the step §4 asks for: "the first message
      that we had", a line the session actually opened with.
    * `entry` — the earliest scheduled message asked OF this session, used only
      when there is no readable transcript to take the line above from. It is
      still the best name here, but for a task scheduled from the New task form
      it is the very message being scheduled, so a client prefilling a Title
      field from it writes the description into the name.
    * `command` — the slash command the session ran, when it contains no prose
      at all. Some sessions really are just `/making-a-release` or `/clear`, and
      that is worth saying: six of the ten genuinely-wordless rows on one real
      machine are this shape, and the row's alternative was the envelope quoted
      back at the user as the name of their own conversation
      (`<command-message>making-a-release</command-message>` — a real title on a
      real machine before this).

    `message` and `entry` are the same shape of string and the client has no way
    to tell them apart by looking. It used to guess — refusing a `message` title
    whenever the composed ask began with it — and a guess cannot tell a
    continuation ("pull today's news" as the session's real first prompt, "pull
    today's news and file it" as the new ask) from an echo, so a session lost the
    name the app already knew. Naming the source is the same information without
    the guess.

    Nothing at all is a real answer, and it stays "": a session with no prose and
    no command has nothing true to be called, and the WORDING of that absence is
    the client's to choose. A placeholder invented here would not stay a
    placeholder — it is what the New task form prefills a Title field with, and a
    prefill the user saves becomes the task's permanent name."""
    custom = str(custom or "").strip()
    if custom:
        return custom[:200], "renamed"
    for entry in reversed(task["entries"]):
        title = str(entry.get("title") or "").strip()
        # The one-box New task form derives the entry's title from the first
        # line of its message (`shortTitle`: the line itself, or clamped at a
        # word boundary with a trailing "…"), so that is not a name the user
        # chose — and treating it as one blocked stable AI titles for the task
        # forever. Only an EXACT match of that derivation is skipped: a title
        # that merely shares a prefix with the message ("Fix" over "Fix the
        # login redirect") is a name a bot or API caller chose, hence `user`.
        # The usage-limit comeback's title is the chat's fixed label for that
        # one entry, not a name for the task: taken as `user`, it would replace
        # the session's real title and block AI titles from then on.
        if schedule.is_comeback(entry):
            continue
        t = title.rstrip("…").strip()
        if t:
            first = next((ln.strip() for ln in
                          str(entry.get("message") or "").splitlines()
                          if ln.strip()), "")
            if first and (t == first or t == _form_short_title(first)):
                continue
        if title:
            return title[:200], "user"
    if rec is not None and rec.get("title"):
        return str(rec["title"])[:200], "ai"
    body, source = first_prompt, "message"
    if not body:
        for entry in task["entries"]:
            text = str(entry.get("message") or "").strip()
            if text:
                body, source = text, "entry"
                break
    line = body.strip().splitlines()[0].strip() if body.strip() else ""
    if not line and rec is not None and rec.get("command"):
        # No prose anywhere, but the session is not featureless — it ran a slash
        # command, and `_absorb` kept the first one for exactly this. Taken
        # verbatim: it is already a name, and a name a user typed.
        return str(rec["command"])[:200], "command"
    return line[:200], source


# ------------------------------------------------------------ task collection


def _new_task(key: str, session_id: str, path: str | None,
              backend: str = "") -> dict:
    # `backend` is which agent's root the transcript was found under ("" for a
    # row with no transcript yet); `_row_backend` finishes the answer.
    # `key_filed_at` is the key-keyed archive stamp (`tasks_store.archived_at`)
    # for a task with no session to file on; `_collect` fills it, `_row` reads
    # it. 0.0 everywhere else, which reads as "not filed".
    return {"key": key, "session_id": session_id, "path": path, "entries": [],
            "backend": backend, "key_filed_at": 0.0,
            "starred": False, "starred_open": False, "starred_at": None}


def _entry_session(entry: dict, by_id: dict | None = None) -> str:
    """Which session a scheduled entry belongs to: **the answer where the run
    has given one, else the input it named**, and "" for neither.

    The two fields are not synonyms and the difference is the whole of this
    function. `claude_session_id` is the ANSWER — the session the turn actually
    ran in, filled in by the watcher from the run's first reporting tick.
    `session_id` is the INPUT — "resume this conversation", empty meaning
    "start a fresh one".

    Reading only the answer meant an entry that NAMES a conversation but has
    not run yet matched nothing, and fell to `pending:<entry-id>` — a second
    row beside the very task it belongs to, which merged into it the moment the
    watcher reported. Two ordinary things do that: a re-send (it carries the
    failed run's session as its `session_id`, and queues instead of going
    immediately whenever that conversation is mid-turn) and a message scheduled
    out of an open chat.

    **Answer first**, because the two can disagree: a resume that forked into a
    new session RAN in `claude_session_id`, and that is the thread the message
    is in whatever it asked for.

    **"" is not an id.** A message with no `session_id` is asking for a fresh
    session, so it must keep falling through to its own `pending:` key —
    grouping on "" would collapse every unrelated fresh-session message in the
    store into a single row.

    **A FOLLOWER READS ITS LEADER'S ANSWER.** `follow_of` names the message
    this one was typed behind, and it exists for the one shape that has no id of
    its own to give: a second message typed into a brand-new chat whose first
    message is still queued. Grouping it anywhere but with the leader forks a
    second `pending:<id>` row beside the very chat it was typed into, which is
    the bug this field was added for (browser QA, 2026-09-12). So the leader's
    own answer is this entry's answer — and "" here is not a failure, it means
    "the leader has not run either", which `_entry_key` finishes by filing both
    under the LEADER's pending key.

    `by_id` is the store keyed by entry id; a caller mid-pass over the entries
    passes its own map, and one holding a single entry passes nothing and has
    the store read for it — but only for an entry that actually follows one.
    """
    session = (str(entry.get("claude_session_id") or "")
               or str(entry.get("session_id") or "")
               or _run_session(entry))
    if session or not str(entry.get("follow_of") or ""):
        return session
    leader = schedule.leader_of(
        entry, _by_entry_id() if by_id is None else by_id)
    if leader is None:
        return ""
    # The leader's run names the session before the scheduler stamps it, for
    # the follower exactly as for the leader (Bugbot): otherwise the leader
    # joined the live session while its follow-ups stayed on `pending:` — one
    # chat split in two rows, and a number burnt.
    return (str(leader.get("claude_session_id") or "")
            or str(leader.get("session_id") or "")
            or _run_session(leader))


def _run_session(entry: dict) -> str:
    """The session a SENT entry's run has opened, read off the run itself, for
    the seconds before the scheduler writes it onto the entry.

    THE NUMBER MUST NOT CHANGE WHEN A QUEUED CHAT STARTS (browser QA,
    2026-09-16: TASK-056 waiting became TASK-057 running). A brand-new chat's
    transcript is on disk within a second of the spawn; the scheduler learns
    the session from its own poll of the run two seconds later
    (`claude_spawn.record_session_when_ready`) and only then stamps
    `claude_session_id`. A listing in that window saw a session with no entry
    and a pending row with no session, numbered the session afresh, and the
    rekey that keeps the pending row's number found the session already
    numbered. The run dir knows sooner — its `session` file, or the live
    registry by pid (`project_queue.run_sessions`) — so the entry is grouped
    onto its session from the first listing after the CLI comes up.

    Only an entry with a run and no session is asked, so the cost is a run-dir
    read per in-flight spawn, never per entry. Best-effort: nothing readable is
    "", which is the answer the entry gave before."""
    run_id = str(entry.get("run_id") or "")
    if not run_id or entry.get("state") not in (schedule.SENDING, schedule.SENT):
        return ""
    # Under the flag only: with the queue off the listing groups exactly as
    # main does — the scheduler's stamp, else `pending:<id>` — and the ring
    # keys `schedule._entry_keys` computes stay the row's own.
    if not project_queue.enabled():
        return ""
    try:
        agent = _agent_module()
        if agent is None:
            return ""
        run_dir = os.path.join(str(agent.RUNS), run_id)
        if not os.path.isdir(run_dir):
            return ""
        found = project_queue.run_sessions(agent, run_dir, {})
    except Exception:  # noqa: BLE001 — a run dir we cannot read names nobody
        return ""
    return next(iter(sorted(found)), "") if found else ""


def _by_entry_id(entries: list[dict] | None = None) -> dict:
    """The scheduler's store keyed by entry id — what `leader_of` walks. An
    INDEX and never the list itself: a caller with entries to visit visits its
    own list, so an entry with no id at all costs a lookup and not a row."""
    if entries is None:
        entries = schedule.list_entries()
    return {str(entry.get("id") or ""): entry for entry in entries}


def _entry_key(entry: dict, by_id: dict | None = None) -> str:
    """The TASK key one scheduled entry is filed under: the session
    `_entry_session` resolved, else `pending:<entry-id>` — the LEADER's id for a
    message typed behind another, its own for everything else.

    `_collect`'s filing rule in one place, because four callers need it and a
    fifth spelling of it would be a row nobody could ring."""
    if by_id is None and str(entry.get("follow_of") or ""):
        by_id = _by_entry_id()
    session = _entry_session(entry, by_id)
    if session:
        return session
    leader = schedule.leader_of(entry, by_id)
    owner = entry if leader is None else leader
    return tasks_store.pending_key(str(owner.get("id") or ""))


# States that mean a scheduled message will never run and never did. In
# `_entry_state`'s vocabulary, so a cancelled or missed OCCURRENCE — which reads
# as `skipped` — is covered by the same tuple, and `error` is NOT: a send that
# broke is news, and `_message_verdict` reports it as `failed`.
#
# `sent` and `sending` are obviously excluded, and so is `pending`: a message
# waiting for its time is work that has not happened yet, not work that never
# will.
_NEVER_RAN = ("cancelled", "skipped", "missed")


def _is_task(task: dict) -> bool:
    """Is this still a task at all?

    A task that never ran DISAPPEARS when its work is cancelled; a task that has
    run keeps its row, in Archive. Deleting a scheduled message cancels its
    entry, and for a message that already fired that is exactly right — there is
    a Claude session behind it with a real transcript, and the row is how the
    user reaches it. For a message that never fired there is nothing behind it
    at all: no session, no transcript, no history. The row that used to survive
    was an empty shell filed under Archive, describing work that did not happen
    and cannot be reached.

    Two boundaries, both of which have to hold or the rule destroys something:

    * **A session keeps the row, always.** `session_id` here is what
      `_entry_session` resolved (the run's answer, else the conversation the
      message named), and a transcript-derived task always has one. If a
      conversation exists, the row stays even with every entry cancelled — the
      transcript is the thing worth keeping (D306), and Archive is where it
      belongs.
    * **Anything left to run keeps the row.** One `pending` entry among a
      hundred cancelled ones is upcoming work, and a row it must appear in. Only
      when NOTHING is left to run, and nothing ever ran, does the task go.

    A mixed thread — one cancelled entry, one that sent — has run, so it stays.
    """
    if task["session_id"] or not task["entries"]:
        # No entries and no session cannot happen — a session-less task exists
        # only because an entry made it — and is kept rather than dropped
        # anyway, because `all()` over nothing is true and a bug upstream must
        # not turn into a row silently disappearing.
        return True
    return not all(_entry_state(entry) in _NEVER_RAN
                   for entry in task["entries"])


def _collect() -> dict[str, dict]:
    """Every task on this machine: one per transcript, plus one per scheduled
    message that names no session at all — minus the ones that are no longer
    tasks (`_is_task`).

    A scheduled entry whose session has no transcript on disk still makes a
    task — the session may be seconds old, it may not have been started yet
    (`_entry_session` groups a pending entry onto the conversation it is going
    to continue), or the transcript may have been moved — rather than dropping
    the user's message on the floor. That task is the same one the run joins
    later, because the key it is filed under does not change when the watcher
    fills the answer in."""
    with _disk_memo():
        return _collect_pass()


def _collect_pass() -> dict[str, dict]:
    tasks: dict[str, dict] = {}
    # EVERY BACKEND'S ROOT, and the root names the backend (D2/D3): a Copilot
    # session's transcript sits under fused's own root in Claude's shape, so
    # it is a task like any other, and which root it came from is the one
    # fact about its agent that costs nothing to know.
    #
    # ONE SESSION CAN HAVE TWO FILES: EnterWorktree moves the conversation into
    # `<munge(root)>--claude-worktrees-<name>/`, and the CLI's exit bookkeeping
    # then re-creates `<munge(root)>/<sid>.jsonl` with no conversation in it.
    # That stub sorts AFTER the worktree bucket (`-` < `/`), so the plain
    # last-wins below would file the task on it and its thread would be empty.
    # A later path only replaces an earlier one that holds a conversation when
    # it holds one too (`tasks_store.holds_conversation`, read for duplicates
    # only).
    for backend, path in tasks_store.transcripts_by_backend():
        session_id = os.path.splitext(os.path.basename(path))[0]
        prior = tasks.get(session_id)
        if (prior is not None and prior["path"]
                and not tasks_store.holds_conversation(path)
                and tasks_store.holds_conversation(prior["path"])):
            continue
        tasks[session_id] = _new_task(session_id, session_id, path, backend)
    # A SEND IS A TASK BEFORE ANY FILE SAYS SO. `tasks_watch.sent_marks()` is
    # the page that made the send telling this process it made it (see
    # `/api/tasks/running`), which is earlier than the transcript, earlier than
    # the CLI's registry row, and — for a brand-new chat — earlier than there
    # being anything on disk at all. A mark on a session nothing else lists
    # becomes a PLACEHOLDER row here, keyed by THE SESSION ID, so the row the
    # transcript makes a moment later is literally this row: same key, same
    # number, no swap for the reader to watch.
    #
    # ITS LIFETIME IS THE MARK'S, and that is the whole of the rule. While the
    # mark stands the row stands; when the mark runs out
    # (`tasks_watch.MARK_TTL_SEC`, or the sender saying the turn ended) the row
    # is whatever the disk says. With a transcript that is a real row and this
    # was only its first fifteen seconds. WITHOUT one — a send whose run died on
    # the spot, a bad model id, a refused spawn — the row DISAPPEARS, because
    # nothing happened: there is no session, no transcript, no entry, nothing to
    # open and nothing to report. Everything a reload can reproduce comes off
    # disk; this is the one thing that cannot, and it is why it has a fuse.
    marks = tasks_watch.sent_marks()
    for session_id, mark in marks.items():
        # Only a send WITH WORDS is a row on its own: a wordless mark (an
        # attachment-only send, a bare liveness ping) has nothing to show and
        # would be a blank card for fifteen seconds (regression review). A
        # session that already has a row keeps its liveness floor either way.
        if session_id not in tasks and str(mark.get("text") or "").strip():
            tasks[session_id] = _new_task(session_id, session_id, None)
    # Indexed once for the whole pass: a follower is filed under the entry it
    # was typed behind, and `leader_of` walks this map rather than the store.
    entries = schedule.list_entries()
    by_id = _by_entry_id(entries)
    for entry in entries:
        if entry.get("state") == schedule.RECURRING:
            # A template never fires and is not a message; its materialised
            # occurrences are, and they are ordinary entries in this list.
            continue
        session_id = _entry_session(entry, by_id)
        if session_id:
            task = tasks.get(session_id)
            if task is None:
                task = tasks[session_id] = _new_task(session_id, session_id, None)
            task["entries"].append(entry)
        else:
            key = _entry_key(entry, by_id)
            task = tasks.setdefault(key, _new_task(key, "", None))
            task["entries"].append(entry)
    for task in tasks.values():
        task["entries"].sort(key=_entry_at)
        # The live send this task is carrying, or None — read once, here, and
        # spent by `_place` (which folder the placeholder belongs to) and `_row`
        # (the words, and the message that shows them). On the task rather than
        # threaded through as a parameter because a task's own send is a fact
        # about the task, and the two readers must not be able to disagree about
        # whether one is standing.
        task["sent"] = marks.get(task["session_id"]) if task["session_id"] else None
    # The drop happens HERE, once, rather than in each endpoint: the listing,
    # the full thread, the calendar window and the read endpoint all collect
    # through this function, so a task that is no longer a task — or one the
    # user deleted — is absent from every one of them and no view has to know
    # why.
    deleted = tasks_store.deleted_state()
    breakouts = tasks_store.breakout_state()
    # THE KEY-KEYED FILING, for the rows that have no session to file on
    # (`tasks_store.ARCHIVED_FILE`): read once per pass like the tombstones,
    # stashed on the task so `_row` needs no new parameter. A task WITH a
    # session is filed on its triage record and never reads this — the key
    # record, if one exists under a pending key the row has since left, is
    # an orphan nothing consults.
    archived = tasks_store.archived_state()
    # THE FAVOURITES (`tasks_store.FAVOURITES_FILE`): global and keyed by task
    # key, so unlike the filing above EVERY task reads it, session or not.
    favourites = tasks_store.favourites_state()
    for key, task in tasks.items():
        if not task["session_id"]:
            task["key_filed_at"] = tasks_store.archived_at(archived, key)
        task["starred"], task["starred_open"] = tasks_store.favourite_of(
            favourites, key)
        task["starred_at"] = tasks_store.favourite_at(favourites, key)
    return {key: task for key, task in tasks.items()
            if _is_task(task) and not _deleted(task, deleted)
            and not _breakout(task, breakouts)
            and not _bot_session(task) and not _merge_session(task)
            and not _expert_session(task) and not _call_breakout_session(task)}


def _bot_session(task: dict) -> bool:
    """A transcript a BOT wrote, which is a conversation, not a task.

    The bots run `claude` with sessions persisted (their conversation is the
    CLI session; `--resume` needs it on disk), in a folder nobody else works
    in — the bot's cache dir, or Super Bot's Inbox. Read off the transcript's
    own cwd (`tasks_store.head`, cached per path and size, and read again for
    every row by `_place` anyway, so this costs the listing nothing). A head
    with no cwd yet is kept: "cannot tell" must not hide a task. Dropped
    HERE, with the other drops, so no view lists it and no number is minted
    for it (`_numbers` runs over what this returns). A build a bot hands to
    Claude Code (`bot.build` → `/api/tasks/create`) runs under the apps
    root, not either folder, and stays a task — it is one."""
    if not task["path"]:
        return False
    from fused_render.bots import paths as bot_paths  # noqa: PLC0415
    return _cwd_fact("bot", _head(task["path"])[0],
                     lambda cwd: bot_paths.is_bot_workdir(cwd, realpath=_realpath))


def _expert_session(task: dict) -> bool:
    """A transcript of an expert's own session (its main chat, a breakout, an update; all run in its home):
    a conversation on the Bots page or a breakout card, not a task. A string test on the transcript's cwd,
    then the experts root must exist, so a machine without one has nothing hidden. `paths` imports nothing
    heavy."""
    if not task["path"]:
        return False
    try:
        from fused_render.experts import paths as sp_paths  # noqa: PLC0415
        return _cwd_fact("expert", _head(task["path"])[0],
                         sp_paths.hidden_from_tasks)
    except Exception:  # noqa: BLE001 — "cannot tell" must not hide a task
        return False


def _call_breakout_session(task: dict) -> bool:
    """A call question's breakout (D1793): a read-only side session run in
    `<home>/call-breakouts/<tab>`, never a task; the same cwd test as
    `_merge_session` (`browser_call_answers.is_breakout_workdir`)."""
    if not task["path"]:
        return False
    from fused_render import browser_call_answers  # noqa: PLC0415
    return _cwd_fact("call-breakout", _head(task["path"])[0],
                     lambda cwd: browser_call_answers.is_breakout_workdir(cwd, realpath=_realpath))


def _merge_session(task: dict) -> bool:
    """A transcript a "Merge with Claude" round wrote: a headless helper
    session in a scratch worktree that is deleted when the job ends, so its
    row would open a folder that no longer exists. Same cwd test as
    `_bot_session` (`contrib.merge_job.is_scratch_workdir`)."""
    if not task["path"]:
        return False
    from fused_render.contrib import merge_job  # noqa: PLC0415
    return _cwd_fact("merge", _head(task["path"])[0],
                     lambda cwd: merge_job.is_scratch_workdir(cwd, realpath=_realpath))


def _entries_for(keys) -> dict[str, list[dict]]:
    """`task key -> its scheduled entries`, for the named keys only.

    `_collect`'s entry pass and nothing else: the same filing rule (`_entry_key`
    — the session an entry resolves to, else the leader's pending key, else its
    own) and the same
    exclusion of recurring TEMPLATES, which never fire and are not messages. What
    it does NOT do is the expensive half — the glob over every transcript on the
    machine, the deleted store, the `_is_task` decision — because a caller that
    already holds a set of keys it has just listed has had all three answered.

    For a caller that has not (a key the listing dropped), this answers with an
    empty list rather than a verdict; it is a narrowing of a collection, never a
    second way to decide what a task is."""
    out: dict[str, list[dict]] = {key: [] for key in keys}
    if not out:
        return out
    entries = schedule.list_entries()
    by_id = _by_entry_id(entries)
    for entry in entries:
        if entry.get("state") == schedule.RECURRING:
            continue
        key = _entry_key(entry, by_id)
        if key in out:
            out[key].append(entry)
    return out


def _rekeyed_pendings(keys) -> dict[str, str]:
    """Rung `pending:<entry-id>` key -> the key the LISTING files that entry
    under, for the keys where the two have drifted apart.

    THE RING AND THE LISTING KEY THE SAME ENTRY OFF DIFFERENT FACTS (Akshil, QA
    2026-09-16: "Recent chats loses tasks when the queue moves forward"). The
    watcher names an entry with `schedule._task_key` — the scheduler's stamp,
    else `pending:<id>` — while the listing has a third source, the run dir the
    entry already spawned (`_entry_session` -> `_run_session`). In the seconds
    between a promoted leader's CLI opening its session and
    `record_session_when_ready` stamping `claude_session_id`, the ring says
    `pending:<id>` and the listing says `<session>`: no row is built for the
    rung key, so it was answered `gone` WITH NOTHING BEHIND IT and the client
    deleted a live row whose replacement had never been rung — it arrived only
    on the 20 s floor read, and a batch promotion rings several keys at once
    ("blank, then only a few tasks").

    So the rung key is translated through the listing's own rule and the row it
    now names is added to the answer. The pending key still leaves in `gone`:
    the client merges the two halves of one payload atomically
    (`mergeTaskChanges`), so gone-plus-row is a clean SWAP — one task, one row,
    under the name the listing gives it — where gone-alone was the data loss.

    Flag-off parity is free: with the queue off `_run_session` answers "" and
    `_entry_key` is `schedule._task_key` spelled again, so nothing here
    translates and the pending key stays the pending key.
    """
    pendings = {key: tasks_store.pending_entry(key) for key in keys}
    pendings = {key: eid for key, eid in pendings.items() if eid}
    if not pendings:
        return {}
    by_id = _by_entry_id()
    out: dict[str, str] = {}
    for key, entry_id in pendings.items():
        entry = by_id.get(entry_id)
        if entry is None:
            continue
        listing_key = _entry_key(entry, by_id)
        if listing_key and listing_key != key:
            out[key] = listing_key
    return out


def _breakout(task: dict, breakouts: dict) -> bool:
    """Is this transcript a breakout — a side chat opened from another chat's
    messages, which keeps its transcript but is never a task (`tasks_store.BREAKOUTS_FILE`)?
    Keyed by session, no revival: a breakout stays one."""
    return isinstance(breakouts.get(str(task["session_id"])), dict)


def _deleted(task: dict, deleted: dict) -> bool:
    """Has the user deleted this task — and has nothing happened since?

    The tombstone (`tasks_store.deleted_at`) carries its WHEN precisely so this
    can be a comparison and not a verdict: the row stays gone only while the
    tombstone is the newest thing about the task. Activity that postdates it
    brings the row back, because the alternative is the one thing a hidden task
    must never do — run invisibly. Two kinds of activity can postdate it:

    * **an entry created after the deletion** — a message scheduled into the
      same conversation later. `created` is the entry's own birth stamp; its
      `due` is deliberately not read, because delete cancels pending entries
      and a cancelled entry's future due time is not news, it is a corpse with
      a date on it;
    * **a user message newer than the tombstone** — somebody said something in
      the session after it was hidden: the reader typing into the conversation
      again, or a scheduled message delivered into it, which writes its own
      `type: "user"` row with the moment it landed. That row, found by reading
      backwards from the end of the transcript (`tasks_store.user_row_after`),
      is the evidence. An unreadable file counts as no evidence, not as
      revival: degrading widens nothing here because the
      tombstone still answers, and a task wrongly hidden is recoverable while a
      delete that silently failed is not — the endpoint's answer is the
      receipt.

    A MOVED MTIME IS NOT A MESSAGE (Akshil, 2026-09-20: "hi r1" deleted, back
    half a minute later as a blank done row). The file being newer than the
    tombstone used to BE the second bullet, and it is not evidence: Claude Code
    writes bookkeeping rows on its way out — `last-prompt`, `ai-title`, `mode`,
    `permission-mode`, `atis-latch`, `cost-state` — which re-create a
    transcript an erase has just removed, seconds or minutes later, whenever
    the process behind the session finally goes. None of them carries a
    timestamp and none of them is a `user` row, so none of them can pass the
    test above. The mtime still runs FIRST, as the cheap gate: a file no newer
    than the tombstone is not read at all, and a listing walks every
    transcript on the machine.

    This is `_revived` restated for a stronger filing — same promise, same
    shape, different record.
    """
    at = tasks_store.deleted_at(deleted, task["key"])
    if at <= 0:
        return False
    for entry in task["entries"]:
        created = tasks_store.epoch(entry.get("created"))
        if created is not None and created > at:
            return False
    path = task["path"]
    if path:
        found = _transcript_stat(path)
        grew = found is not None and found[1] > at
        if grew and tasks_store.user_row_after(path, at):
            return False
    return True


def _workdir(target: str) -> str:
    """A target's project folder — the rule agent.py:_workdir applies before
    Claude Code ever sees the path, restated here because it is what decides
    which project a task belongs to (§2). A target that no longer exists is
    read as a file, which is the common case for one that was deleted."""
    target = str(target or "")
    if not target:
        return ""
    return target if _fs("isdir", target) else os.path.dirname(target)


# `_task_canvas`'s roots: canvases base -> {env: {normpath, realpath}}. `_row`
# runs per task per poll, and a realpath walks every segment; the roots do
# not move while the server runs (only the test override changes the base).
_CANVAS_ROOTS_MEMO: dict[str, dict[str, set[str]]] = {}


def _canvas_roots(canvases) -> dict[str, set[str]]:
    from fused_render.fusedcli import workbench_env_choices

    base = canvases.canvases_base()
    roots = _CANVAS_ROOTS_MEMO.get(base)
    if roots is None:
        roots = {}
        for env in workbench_env_choices():
            # Where clones live (`<env>/user`, D1476): a task under `team/`
            # or `public/` — reference copies — is on no canvas page.
            root = canvases.clones_root(env)
            roots[env] = {os.path.normpath(root), os.path.realpath(root)}
        _CANVAS_ROOTS_MEMO[base] = roots
    return roots


def _is_canvas_node_file(file: str) -> bool:
    """A node's source at the clone's top level — the same suffixes the
    snapshot reads as node sources (canvas_snapshot `_SOURCE_SUFFIXES`: UDF
    `.py`, widget `.json`, note `.md`, html `.html`), never a dotfile."""
    from fused_render.canvas_snapshot import _SOURCE_SUFFIXES

    return not file.startswith(".") and file.endswith(_SOURCE_SUFFIXES)


def _task_canvas(target: str) -> dict | None:
    """The canvas a task is on — `{env, name, file}` — or None.

    A task whose target is a canvas CLONE (`~/Fused/canvas/<env>/user/<name>`,
    canvases.clones_root) or a NODE in it (a top-level file of the clone,
    `<udf>.py` / `<widget>.json`) opens on the canvas page, not in the
    explorer: the shell's door (`tasks-lib.taskHref`) lands on `/canvases/
    <env>/<name>` with the node selected and the chat on the task's session
    (owner, 2026-10-20: "it should go to the proper canvas page, with the node
    selected and the session in focus on the right side"). `file` is "" for
    the clone itself (the canvas chat) and the node's file name otherwise.

    Anything deeper than one level — a `.sync/` internal, a nested file — or
    a top-level entry that is not a node source (`.sync` itself,
    `canvas.toml`; `_is_canvas_node_file`) is not a node the canvas page can
    show, so it answers None and keeps the explorer door. Compared through `realpath` as well as
    the plain path because the CLI wrapper reaches a clone through `pwd -P`,
    and a task made from inside one may name it either way. No existence
    check: a task on a deleted clone still names the door that was its own.
    A reference copy at `user/<name>` (marker `mirror`) is no clone: None.
    """
    target = str(target or "").rstrip("/\\")
    if not target:
        return None
    memo = getattr(_PASS, "memo", None)
    if memo is None:
        return _task_canvas_of(target)
    hit = memo.canvas.get(target, _ABSENT)
    if hit is _ABSENT:
        hit = memo.canvas[target] = _task_canvas_of(target)
    # A row owns its dict: the memo's copy is never the one a row carries.
    return dict(hit) if hit is not None else None


def _task_canvas_of(target: str) -> dict | None:
    from fused_render import canvases

    from fused_render import canvas_marker

    cands = {os.path.normpath(target), _realpath(target)}
    for env, bases in _canvas_roots(canvases).items():
        for base in bases:
            for cand in cands:
                if not is_within(cand, base, strict=True):
                    continue
                rest = cand[len(base) + 1:].split(os.sep)
                name = rest[0]
                if not canvases._NAME_RE.match(name) or len(rest) > 2:
                    continue
                file = rest[1] if len(rest) == 2 else ""
                # A NODE is a source file the snapshot knows (`.py`, `.json`,
                # `.md`, `.html`), nothing else at the top level: `.sync/`
                # itself or `canvas.toml` is not a node the workbench can
                # select, and a task on one keeps the explorer door.
                if file and not _is_canvas_node_file(file):
                    continue
                # A reference copy at `user/<name>` (marker `mirror`) is
                # read-only and not opened on the canvas page (D1478). A
                # folder that is gone keeps its door.
                if canvas_marker.folder_state(
                        os.path.join(base, name)) == canvas_marker.STATE_MIRROR:
                    return None
                return {"env": env, "name": name, "file": file}
    return None


# `_task_entry`'s memo: folder -> (dir mtime, answer). `_row` runs for every
# task on every listing poll, and a listdir per app folder per poll adds up on a
# long list; a folder whose mtime has not moved has not gained or lost a page.
_ENTRY_MEMO: dict[str, tuple[float, str]] = {}


def _task_entry(target: str) -> str:
    """The app page a FOLDER target opens as, "" for anything else.

    Akshil, 2026-10-06: "any folder we open from the tasks page should open
    app by default". The shell's door (`tasks-lib.taskHref`) lands on this
    instead of the folder listing when it is set. Two rules, in order: the
    marker rule every other app surface uses (`app_listing.app_entry` — the
    first `.html` declaring `<meta name="fused-app">`), then a plain
    `index.html` when the folder has one, which is the literal ask and what a
    folder holding an unmarked page is to the reader opening it. A file target
    answers "" — the task already points at a page — and so does every folder
    that cannot be read.
    """
    target = str(target or "")
    if not target:
        return ""
    memo = getattr(_PASS, "memo", None)
    if memo is None:
        return _task_entry_of(target)
    hit = memo.entry.get(target)
    if hit is None:
        hit = memo.entry[target] = _task_entry_of(target)
    return hit


def _task_entry_of(target: str) -> str:
    if not _fs("isdir", target):
        return ""
    try:
        stamp = os.stat(target).st_mtime
    except OSError:
        return ""
    memo = _ENTRY_MEMO.get(target)
    if memo is not None and memo[0] == stamp:
        return memo[1]
    try:
        entry = app_listing.app_entry(target) or ""
        if not entry:
            plain = os.path.join(target, "index.html")
            entry = plain if os.path.isfile(plain) else ""
    except OSError:
        entry = ""
    _ENTRY_MEMO[target] = (stamp, entry)
    return entry


def _web_of(task: dict) -> dict | None:
    """The row's `web` field (contract §5, D1742): `{profile, profile_name,
    profile_colour, site, last_url, sites, provisional}` plus the private
    `_target` `_place` takes off it, for a session `web.json` knows — None for
    every other row and while the Browser tabs switch is off."""
    if not browser_profiles.enabled():
        return None
    rec = browser_sites.web_record(task.get("session_id"))
    if rec is None:
        return _site_file_web(str(task.get("target") or ""))
    origin = str(rec.get("origin") or "")
    profile = browser_profiles.get(rec.get("profile"))
    folder = profile["path"] if profile else (os.path.dirname(origin) if origin else "")
    if origin and _fs("isfile", origin):
        target = origin
    else:
        target = folder or task.get("target") or ""
    site = os.path.basename(origin)
    if site.endswith(browser_sites.EXT):
        site = site[:-len(browser_sites.EXT)]
    return {"profile": rec.get("profile"),
            # A deleted profile's chat names it by its last known name.
            "profile_name": (profile["name"] if profile
                             else browser_profiles.last_known_name(rec.get("profile"))),
            "profile_colour": profile["colour"] if profile else None,
            "site": site or None,
            "last_url": str(rec.get("last_url") or ""),
            "sites": [x for x in rec.get("sites") or [] if isinstance(x, str)],
            "provisional": bool(rec.get("provisional")),
            "_target": target}


_SITE_FRONT = re.compile(r"([a-z0-9.-]+?)(?:_(\d+))?")


def _site_front_page(site: str) -> str:
    """A site key's front page (the client's `siteOpenUrl`): `host_port` reads
    http with the port; an IPv6 or hashed key names no host → ""."""
    m = _SITE_FRONT.fullmatch(site or "")
    if not m:
        return ""
    host, port = m.groups()
    if "." not in host and host != "localhost":
        return ""
    return f"http://{host}:{port}/" if port else f"https://{host}/"


def _site_file_web(target: str) -> dict | None:
    """A chat with NO `web.json` record whose target is a site file in a
    profile folder (started from the explorer's "New task here" on it, or
    the task form) is a web chat all the same (D1742): its `web` derived —
    the profile from the folder's marker, the site from the file (the `site`
    inside is its identity), its last page from the file, else the site's
    front page."""
    if not target.lower().endswith(browser_sites.EXT) or not _fs("isfile", target):
        return None
    folder = os.path.dirname(os.path.abspath(target))
    if os.path.dirname(folder) != os.path.abspath(browser_profiles.browser_dir()):
        return None
    marker = browser_profiles.read_marker(folder)
    if marker is None:
        return None
    data = browser_sites.read_file(target)
    site = str(data.get("site") or "") or browser_sites._stem(target)
    last = str(data.get("last_url") or "")
    if not re.match(r"^https?://", last, re.I):
        last = _site_front_page(site)
    profile = browser_profiles.get(marker["id"])
    return {"profile": marker["id"],
            "profile_name": profile["name"] if profile else os.path.basename(folder),
            "profile_colour": profile["colour"] if profile else marker.get("colour"),
            "site": site or None,
            "last_url": last,
            "sites": [site] if site else [],
            "provisional": False,
            "_target": target}


def _in_browser_profiles(task_or_row: dict) -> bool:
    """A task whose folder is under `<fused_dir>/browser/` (a browser profile,
    D1741) carries no repo, branch or PR tags: a repo above the workspace
    would otherwise lend them to every web chat. Only while the Browser tabs
    switch is on: with it off a `browser/` folder of the user's own keeps its
    tags (the spelling first, so the switch is read only for those rows)."""
    return browser_profiles.is_under_browser(
        str(task_or_row.get("project") or task_or_row.get("target") or ""),
        resolve=False) and browser_profiles.enabled()


def _place(task: dict) -> None:
    """Fill in a task's project, target and creation order.

    The project is the transcript's own `cwd` where there is one — the encoded
    directory name is lossy (Claude Code turns literal hyphens into separators
    too), so it is only the fallback — and otherwise the folder of whatever the
    scheduled message was pointed at.

    The target, for a chat with no scheduled entry, prefers the FILE the chat's
    pane was on (`tasks_store.head`'s fourth answer, read out of the
    `<live-app-state>` block) over the project folder: opening the task should
    land where the user was actually looking. A scheduled entry's own target
    still wins — it is the thing the job was pointed at — and a pane file that
    no longer exists on disk falls back to the folder rather than opening a
    view of nothing."""
    cwd = None
    first_ts = None
    prompt = ""
    pane = ""
    entrypoint = None
    if task["path"]:
        cwd, first_ts, prompt, pane, entrypoint = _head(task["path"])
    # ENTRYPOINT (2026-09-18): "cli" (interactive terminal) vs "sdk-cli"
    # (headless/programmatic, what claude_agent/agent.py's spawn
    # produces) off the same head-parsed record `cwd`/`prompt`/`pane` already
    # come from — see tasks_store.head's own doc comment. Stored UNDEFINED,
    # never a placeholder default, when the transcript has none (an older
    # session, or the head read failed): task-status-notify.ts's gate must
    # treat "unknown" the same as "not cli" (fail open), and a fabricated
    # default here would make that distinction impossible to draw correctly
    # downstream.
    task["entrypoint"] = entrypoint
    entries = task["entries"]
    target = str(entries[-1].get("target") or "") if entries else ""
    # A GUESSED project mints no number (`_numbers`). The directory-name
    # decode below is lossy — every hyphen reads as a separator, so
    # `-private-tmp-pqueue-qa-alpha` comes back as `/private/tmp/pqueue/qa/alpha`
    # — and a number allocated against that string lives in a counter of its
    # own; the folder's real counter then hands the same number out again the
    # moment the transcript says where it is (two TASK-002s in one folder,
    # browser QA 2026-09-16). The row is still FILED under the guess for this
    # one listing, so it has a lane and a folder chip; only the allocation
    # waits for the first row that carries a cwd, which is seconds away.
    task["project_guessed"] = False
    # A PLACEHOLDER HAS ONLY THE SEND TO GO ON — no transcript to read a `cwd`
    # out of, no entry to take a target from — so the mark supplies both: the
    # file the message was sent about is the target, and its folder (`_workdir`,
    # the same rule the run itself applies) is the project. Gated on having
    # neither of the other two sources, so a session that HAS a transcript keeps
    # reading its own `cwd` and its own pane file; the mark is a floor under a
    # row with nothing, never an override of something.
    sent = task.get("sent") or {}
    if not task["path"] and not entries and sent.get("file"):
        target = str(sent["file"])
    if not prompt:
        # …and the same for the title. `_title`'s `message` source is "the line
        # the session opened with", which for a send this app has not seen land
        # yet is exactly the words that were sent — a placeholder row named
        # after the message, in the same source the transcript will name it in a
        # moment, rather than a nameless row that acquires a title on the next
        # poll.
        prompt = str(sent.get("text") or "")
    task["first_prompt"] = prompt
    if not cwd:
        cwd = _workdir(target)
        if not cwd and task["path"]:
            cwd = sessions._decode_project_dir(
                os.path.basename(os.path.dirname(task["path"])))
            task["project_guessed"] = bool(cwd)
    # A PROFILE RENAMED WHILE THIS CHAT RAN (D1741): its transcript still
    # names the old folder until the reconcile carries it; the chat is the
    # profile's all the same — its current folder, never "missing".
    task["project"] = browser_profiles.current_path(tasks_store.project_of(cwd or ""))
    target = browser_profiles.current_path(target)
    pane = browser_profiles.current_path(pane or "")
    # AN ENTRY'S TARGET THAT IS GONE falls back to its folder too (Akshil,
    # 2026-11-08), the rule the pane file below already follows: a scheduled or
    # page-made task whose file a turn renamed or split still opens — and
    # follows up — on the folder, which is where `agent._start` runs it. Only
    # while that folder is there: a deleted folder keeps naming the door that
    # was its own (`_task_canvas`, the missing-folder chip), and so does a gone
    # path with no extension — that was a folder, not a file in one.
    if target and not _fs("exists", target):
        gone = target.rstrip("/\\")
        parent = os.path.dirname(gone)
        if (os.path.splitext(os.path.basename(gone))[1]
                and parent and _fs("isdir", parent)):
            target = parent
    task["target"] = target or (
        pane if pane and _fs("isfile", pane) else task["project"])
    # A CHAT STARTED ON A WEB TAB (D1742): its row names the profile and the
    # site, and opens on its ORIGIN domain file — the profile folder when
    # that file is gone.
    web = _web_of(task)
    task["web"] = web
    if web is not None:
        task["target"] = web.pop("_target")
    if first_ts is None and entries:
        first_ts = (tasks_store.epoch(entries[0].get("created"))
                    or _entry_at(entries[0]))
    if first_ts is None and sent.get("at"):
        # A placeholder's only clock. It is fixed for the row's whole life in
        # exactly the way this value has to be: the transcript that lands a
        # moment later has a FIRST record older than nothing, so the minimum
        # below still settles on the file's own answer and the number this
        # allocates is the number that row keeps (same key — see `_collect`).
        first_ts = float(sent["at"])
    task["order"] = first_ts
    # WHEN THE TASK BEGAN — the row's `started`, and deliberately NOT `order`
    # above, which this must not disturb: `order` decides the sequence new task
    # NUMBERS are handed out in (`_numbers` → tasks_store.ensure_ids), a
    # once-per-key decision that has already been made for every task that has a
    # number, so changing what it means would renumber nothing and confuse
    # everything.
    #
    # WHY THE TWO CANNOT BE THE SAME VALUE (bugbot, PR #984). `order` SWITCHES
    # SOURCE the moment a transcript exists: before that it is the entry's
    # `created`, and after it is the transcript's first record. For allocation
    # that is harmless — a number is allocated once and then kept — but a row's
    # `started` is a listed fact, and a fact that changes under a listed row is
    # the kind of thing a view sorting by it would move on. (The Cards wall did
    # sort by it for a while; it now shares the List's order — the time each
    # row prints, shell/tasks-lib.sortByLane — and nothing on the client orders
    # by `started` today. The field stays fixed regardless, for whoever next
    # reads it.) Two tasks created seconds apart could swap places when the
    # second's transcript landed; a run scheduled days before it fires would
    # jump the moment it spoke.
    #
    # So: THE EARLIEST CLOCK WE HAVE. `created` is written when the message is
    # scheduled and always precedes the first thing the run says, so once a task
    # has one the minimum is fixed for good and the transcript's arrival cannot
    # move it. A hand-typed session — no entry, no `created` — takes its
    # transcript's first record, which is equally fixed: a transcript's FIRST
    # line is the one line in it that never changes.
    #
    # `first_ts` is read after the fallback above, so an entry with no `created`
    # stamp at all contributes its due time here rather than nothing. That is the
    # one shape whose `started` can still move (due time, then the transcript's
    # first record if it is earlier) — and the scheduler writes `created` on
    # every entry it makes, so it is a shape this server does not produce.
    created = (tasks_store.epoch(entries[0].get("created")) or 0.0) if entries else 0.0
    began = [stamp for stamp in (created, first_ts) if stamp]
    task["started"] = min(began) if began else 0.0


def _numbers(tasks: dict[str, dict]) -> dict[str, str]:
    """Task numbers for everything in the listing, allocating what is missing.

    The rekey pass is what makes §5 hold: a pending row that has just run now
    has a session id, and its number moves onto that key instead of a second one
    being allocated under it."""
    store = tasks_store.task_ids()
    rekeys = []
    for task in tasks.values():
        if not task["session_id"]:
            continue
        for entry in task["entries"]:
            old = tasks_store.pending_key(str(entry.get("id") or ""))
            if old in store and task["key"] not in store:
                rekeys.append((old, task["key"]))
                break
    # A task whose project is only a GUESS (`_place`) is left out of the
    # ALLOCATION — a number it does not have yet is minted, from the right
    # counter, by the first listing that reads its cwd. A number it already
    # HAS is still its number (Bugbot, PR #1124): the store is read for it below
    # rather than written, so a session numbered before this rule, or one whose
    # transcript never records a cwd, keeps wearing what it was given.
    items = [(task["key"], task["project"], task["order"])
             for task in tasks.values()
             if not task.get("project_guessed")]
    try:
        numbers = tasks_store.ensure_ids(items, rekeys)
    except OSError:
        # A read-only state dir must not cost the user their task list; the
        # numbers simply stay blank until it is writable again.
        return {}
    for task in tasks.values():
        if not task.get("project_guessed") or task["key"] in numbers:
            continue
        stored = tasks_store.stored_number(store, task["key"])
        if stored:
            numbers[task["key"]] = stored
    return numbers


def _task_number(task_key: str, tasks: dict[str, dict]) -> str:
    """The number for ONE task, allocated now if it has none — the listing's own
    `_numbers`, over a collection the caller already holds.

    **A QUEUED SEND'S ANSWER HAS TO BE ABLE TO NAME ITS OWN TASK** (Akshil,
    2026-09-12). A brand-new chat whose first message queues is a
    `pending:<entry>` task that nothing has listed yet, so `POST
    /api/tasks/queue/admit` used to answer with a position, a holder and no
    number at all: the bubble said "queued · behind TASK-041" about a task it
    could not call anything, and the name only appeared when the next full
    listing came round. Minting HERE is what makes it the same number — not a
    second one — that the row is built with a moment later:
    `tasks_store.ensure_ids` is allocate-once and keyed by the task key, so the
    listing finds the record already there and writes nothing.

    `_place` first, because the allocation reads two facts a freshly collected
    task does not have yet: the project (which counter the number comes out of)
    and the order (the sequence backfilled numbers are handed out in). The same
    two, computed the same way, as the listing — which is the whole reason this
    goes through `_place`/`_numbers` rather than calling `ensure_ids` with a
    project of its own guessing.

    "" for a key the collection does not hold — the entry was cancelled from
    another window between the write and this read — which is how every other
    absent id on this wire reads, and for a state dir that cannot be written
    (`_numbers` swallows that: no numbers is a cost the task list survives)."""
    task = tasks.get(task_key)
    if task is None:
        return ""
    _place(task)
    return _numbers({task_key: task}).get(task_key, "")


# ------------------------------------------------------------------ liveness


def _live(path: str | None, now: float,
          session_id: str = "") -> tuple[bool, float, bool]:
    """(is this session running, when was it last active, did the SENDER say a
    turn had just started here).

    The same 45-second rule as the sessions inbox, and the same tail read — a
    transcript's mtime alone lies, because Claude Code appends housekeeping
    records after the turn is over. Skipped entirely for a file nothing has
    touched in 90 seconds: it is stale either way, so the read would only be
    deciding what kind of stale.

    The third value is EVIDENCE vs TESTIMONY. The first two are inferred from
    files — timestamps a later rule is entitled to re-read and discount
    (`_verdict_outvotes_live`). The mark is the page that made the send saying
    it made it, which no reading of the transcript can outvote, and a caller
    that discounts it has thrown away the one fact this whole path exists to
    carry.

    It is the state of the mark, NOT which branch below won (Bugbot, PR #1163).
    Reporting it only where the mark decided the answer meant it went false the
    instant the registry caught up and said `busy` — so a row could show the
    send, drop back to done two seconds later when the echo rule got its vote
    back, and only return when the prompt reached the transcript. Same lag,
    with a flicker in front of it. The send either happened in the last fifteen
    seconds or it did not, and no other fact makes it un-happen.

    True implies running: `is_marked_running` is the one thing consulted for
    it, and every way a mark is stood down — its own TTL, a registry that went
    `busy` then wasn't, or the sender itself saying the turn ended
    (`mark_idle`, `POST /api/tasks/idle`) — lives there, not here. That last
    one is what keeps a FAST turn from wearing the ring for the rest of the
    mark's fifteen seconds: the reply landing is news the same page can say
    the instant it knows it, same as the send was.

    `session_id` is for the ONE task shape that has no transcript to name
    itself with: a placeholder built out of a live send alone (`_collect`).
    There is no file to read, so the mark is not merely the best evidence
    here — it is all of it. Optional, because every other caller has a path
    and the path already carries the id (the transcript is named for its
    session), and reading it twice could only produce two answers."""
    if not path:
        if tasks_watch.is_marked_running(session_id):
            # A send in flight into a session nothing has written yet. `now` is
            # the honest last-active — the turn is happening as this is read —
            # exactly as it is on the marked branch below.
            return True, now, True
        return False, 0.0, False
    found = _transcript_stat(path)
    if found is None:
        return False, 0.0, False
    mtime = found[1]
    session_id = os.path.splitext(os.path.basename(path))[0]
    marked = tasks_watch.is_marked_running(session_id)
    # The live registry (tasks_watch) knows what a running `claude` SAYS it is
    # doing, which beats inferring it from the file: `busy` is running whatever
    # the tail's timestamps add up to, and `idle` is not, even if housekeeping
    # touched the file a second ago. Its last-active stamp is used only when it
    # is newer than the transcript's — a registry row is rewritten on status
    # changes, not on every message, so the file can know the later moment.
    from_registry = tasks_watch.live_from_registry(session_id, mtime)
    # …EXCEPT IN THE FIRST SECONDS OF A TURN THIS APP SENT (tasks_watch
    # `mark_running`). A chat here runs `claude -p`, whose registry row lands two
    # to four seconds after the process starts — so both "no row at all" and "the
    # previous turn's idle row" read as done, and every turn sent from this app
    # wore a done ring for its first seconds; a short turn for the whole of it
    # (Akshil, 2026-09-15).
    #
    # While the send's mark is alive, ONLY `busy` outranks it: a registry saying
    # the turn is running is the same answer from a better source, and every
    # other answer is a file that has not caught up. `now` is the honest
    # last-active — the turn is happening as this is read — and the mark expires
    # on its own, so a run that died on the spot settles without a write.
    if marked and not (from_registry and from_registry[0]):
        return True, now, True
    if from_registry is not None:
        running, active = from_registry
        if now - mtime <= sessions._STALE_TAIL_SEC:
            _activity, last = sessions._tail(path, mtime)
            file_active = last.timestamp() if last is not None else mtime
        else:
            file_active = mtime
        return running, max(active, file_active), marked
    if now - mtime > sessions._STALE_TAIL_SEC:
        return False, mtime, marked
    activity, last = sessions._tail(path, mtime)
    running = (now - activity) < sessions._RUNNING_WINDOW_SEC
    return running, (last.timestamp() if last is not None else mtime), marked


# --------------------------------------------------------------- the endpoints


# The message states that mean it WILL NEVER RUN: called off, or an occurrence
# that was passed over. Its due time dates nothing (`_row`'s `last_active`).
_NEVER_RUNS = (schedule.CANCELLED, "skipped")


def _next_run(entries: list[dict]) -> tuple[float, str, bool]:
    """When this task NEXT runs, WHICH entry that run is, and whether it REPEATS
    — `(0.0, "", False)` for a task with nothing pending.

    The third is the row's repeat glyph (Akshil, 2026-09-11: "for repeating
    tasks we say 'in 1h [repeat icon]'"): an occurrence carries its template's
    id, and that is the whole test. Decided here, over the same entry the time
    and the id name, so the glyph cannot describe a different run than the one
    the chip is timing — and here rather than on the client because the window
    may not hold the run at all (the paragraph below).

    This exists because the three messages a row carries cannot answer it. The
    tail is the three newest by `at`, and on this branch an OVERDUE pending is an
    ordinary state (past scheduling is allowed, catch-up is unbounded), so two
    sent runs plus next month's occurrence are enough to push the run that should
    happen FIRST out of the window entirely. The Board orders Upcoming by
    soonest-next-run; read from the window alone that order buries exactly the
    work it exists to surface. `min(at)` over every pending entry is the fact the
    lane actually wants, and here — where the whole set is already in hand,
    before the tail is cut — it is free.

    Widening `task.messages` was the other way to close it and is the wrong one:
    a fourth (or twentieth) message is another row of tail held per session for
    every session on the machine, paid on every poll, to fix a minority of rows.

    TWO fields rather than one, because the sort and the button have to widen
    TOGETHER. `runNowTarget` fires an ENTRY ID, and a card promoted to the top of
    Upcoming on a run whose id the row does not carry would Run now some other
    message than the one the order just promised. So an entry with no readable id
    is not eligible to be the named next run at all: naming it would put the lie
    back, one field further along.

    `_entry_at` is the due time and never `fired` (see there), and an entry with
    no readable due time is skipped for the same reason — the alternative is
    claiming the task runs next at the epoch, which would pin it to the top of
    the lane forever.

    On an exact tie the FIRST in store order wins, which is the older of the two
    (the store appends). A tie is also the one case where the client may fire a
    different entry than the one named here: `runNowTarget` prefers a message it
    is HOLDING over an equally-due one it can only name, because that one has a
    printed id. Both are due at the same second, so the time the lane orders by
    is the same either way and the order still promises what the button sends.
    """
    best_at = 0.0
    best_id = ""
    best_repeats = False
    for entry in entries:
        if str(entry.get("state") or "") != schedule.PENDING:
            continue
        entry_id = str(entry.get("id") or "")
        if not entry_id:
            continue
        at = _entry_at(entry)
        if not at:
            continue
        if not best_at or at < best_at:
            best_at, best_id = at, entry_id
            best_repeats = bool(entry.get("template_id"))
    return best_at, best_id, best_repeats


# THE TITLE PR #1107's COMEBACK FILES ITSELF UNDER — `protocol/quota.ts`
# CONTINUE_TITLE, restated here because it is a wire fact between the chat that
# schedules the continuation and the row that times it. The chat is the only
# thing that writes it, and it writes it on that entry alone.
COMEBACK_TITLE = schedule.COMEBACK_TITLE


def _comeback_at(entries: list[dict]) -> float:
    """WHEN THE USAGE-LIMIT CONTINUATION RUNS — the soonest pending entry of this
    task that is the comeback the chat scheduled, and 0.0 when there is none.

    NOT `_next_run` (🟡 review, 2026-09-12). `resumes_at` is read as "this
    stopped run picks itself back up then", and the next run of ANY kind is a
    different fact: a task that hit the limit at noon and also has a nightly
    repeat due at 6pm would have told the reader the window reopens at 6pm — a
    sentence about the plan's clock built out of somebody's calendar.

    The test is the comeback's two marks (`schedule.is_comeback`):
    `scheduleComeback` posts one entry, on this session, with that title and
    a fixed prompt — a person's own message under the same title is not it.
    0.0 when the comeback was cancelled or its POST
    failed, which is how every other absent time on the row reads.
    """
    best = 0.0
    for entry in entries:
        if str(entry.get("state") or "") != schedule.PENDING:
            continue
        if not schedule.is_comeback(entry):
            continue
        # One booked for a reset days away is being called off (the listing's
        # sweep, `_stale_comebacks`): it is no promise to print.
        if schedule.comeback_too_far(entry):
            continue
        at = _entry_at(entry)
        if not at:
            continue
        if not best or at < best:
            best = at
    return best


def _stale_comebacks(task: dict) -> list[str]:
    """THE COMEBACKS THIS CONVERSATION HAS OUTLIVED — pending usage-limit
    continuations booked BEFORE the newest row the API served into its
    transcript (`served_at`, `_note_served`).

    A reply after the limit means the window is open again — another account,
    the terminal, a Retry now, the reset — and "continue where it stopped"
    fired into a chat that already went on redoes work. The chat used to be the
    only thing that cancelled it (`run-controller.retireErrors`), which needed
    that chat mounted and watching the reply land; this is the same rule read
    off the transcript, so a task finished elsewhere or a page reloaded later
    drops it too. Read off the scan the row was just built from first; only a
    comeback that survives that pays for a transcript-tail read.

    AND EVERY OTHER COMEBACK `schedule.comeback_retired` would call off at
    claim (Akshil, 2026-12-07): one booked for a reset five hours or more
    away (the weekly or monthly window — a Done session read "in 24d" off one
    due Dec 31), and one booked AFTER the reply that resumed the chat, which
    the clock comparison above can never catch. Called off here rather than
    at its due time, so it leaves the row, the Calendar and the chat's
    "Paused" banner now — duplicates included, every one on the session."""
    rec = _SCAN.get(task["path"]) if task.get("path") else None
    served = float((rec or {}).get("served_at") or 0.0)
    stale = []
    for entry in task["entries"]:
        if str(entry.get("state") or "") != schedule.PENDING:
            continue
        if not schedule.is_comeback(entry) or schedule._asked_again(entry):
            continue
        booked = tasks_store.epoch(entry.get("created")) or 0.0
        if (served and booked and served > booked) \
                or _comeback_retired_memo(task, rec, entry):
            stale.append(str(entry.get("id") or ""))
    return [entry_id for entry_id in stale if entry_id]


# session key -> ((transcript path, size), {entry fingerprint: verdict}). See
# `_comeback_retired_memo`.
_RETIRED_MEMO: dict[str, tuple[tuple[str, int], dict[tuple, bool]]] = {}


def _comeback_retired_memo(task: dict, rec: dict | None, entry: dict) -> bool:
    """`schedule.comeback_retired(entry)`, remembered per session while its
    transcript is unchanged.

    That call globs for the transcript and reads its 16 KB tail (and the last
    turn) — per pending comeback, on every listing build. Its answer is a
    function of the transcript (append-only, so its size moves on any write,
    and the scan this listing just did already stat'ed it) and of the entry's
    own times, so an unchanged transcript and entry cost no IO at all."""
    key = str(task.get("key") or task.get("session_id") or "")
    stamp = (str(task.get("path") or ""), int((rec or {}).get("size", -1)))
    held = _RETIRED_MEMO.get(key)
    verdicts = held[1] if held is not None and held[0] == stamp else {}
    fingerprint = (str(entry.get("id") or ""), str(entry.get("created") or ""),
                   str(entry.get("due") or ""), str(entry.get("message") or ""))
    if fingerprint not in verdicts:
        verdicts[fingerprint] = schedule.comeback_retired(entry)
    _RETIRED_MEMO[key] = (stamp, verdicts)
    return verdicts[fingerprint]


# ---------------------------------------------- stable AI titles (haiku queue)
#
# Behind `task_summary_titles_enabled` (default off): a session's stable AI
# title is (re)written by haiku (claude_sessions `_session_title`) and stored
# on the session's record in `session_settings.json` (`ai_title`). This queue
# carries titles ONLY: the in-chat recap fold is produced on demand by the
# chat itself (`chat_recap_enabled`), never from here, and never titles a row.
#
# The listing only FEEDS this: `_title_candidate` is a dict lookup and an
# append, the queue push is O(1), and ONE daemon thread runs haiku one job at
# a time, newest reply first. A turn is asked about once per server life
# (`_recap_seen`), failures included. EVERY eligible session is queued, not a
# capped few: the queue drains newest-first, so the rows at the top of the list
# get theirs first and an old backlog trickles in behind them.

# TWO LANES, one thread. A feature that ships to people with hundreds of old
# chats must not turn "flag on" (or every boot with it on) into a haiku storm
# that competes with the turns they are living in:
#
#   * FRESH — a reply from the last `_RECAP_FRESH_WINDOW_S` (1 h). Served first,
#     newest first, as soon as the turn has settled for `_RECAP_SETTLE_S`.
#   * BACKFILL — everything older. Served only while the fresh lane is empty,
#     newest first, no sooner than `_RECAP_BACKFILL_DELAY_S` (2 min) after the
#     worker came up (so boot, the index warm-up and the first listings settle
#     first), at most one per `_RECAP_BACKFILL_GAP_S` (15 s), and not at all
#     while any task on the machine is `in_progress` — a running Claude turn
#     means the user is working, and the old history can wait.

# A settled-turn title refresh is queued only this long after the turn ended.
# Someone who answers inside a minute makes it stale before anyone reads it.
_RECAP_SETTLE_S = 60.0
_RECAP_FRESH_WINDOW_S = 3600.0
_RECAP_BACKFILL_DELAY_S = 120.0
_RECAP_BACKFILL_GAP_S = 15.0

_recap_cond = threading.Condition()
_recap_heap: list = []      # FRESH lane: (-reply_at, seq, job), newest first
_recap_backfill: list = []  # BACKFILL lane, same shape
_recap_busy = False         # a task is in_progress, as of the latest listing
_recap_started = 0.0        # monotonic, when the worker first came up
_recap_last_backfill = 0.0  # monotonic, the last backfill call's start
_recap_seen: set = set()    # (session_id, for_uuid, reply_at) ever queued
_RECAP_SEEN_MAX = 4000      # a dedupe guard only; see `_recap_feed`
# A stored FAILURE (`""`) is retried once it is this old. The usual cause is
# transient — haiku refused during a rate-limit window — and without a retry
# one bad minute would title that turn by its reply for good.
_RECAP_RETRY_S = 600.0
#: STABLE AI TITLES (`task_summary_titles_enabled`): a session's title is
#: refreshed once the reader has sent this many more prompts than when the
#: stored one was written — often enough that the title follows the work,
#: rarely enough that it never follows a single message or reply.
TITLE_REFRESH_PROMPTS = 3
_recap_seq = 0
_recap_thread: threading.Thread | None = None


def _title_candidate(task: dict, rec: dict | None, status: str, reply: str,
                     settings: dict | None, title: str, source: str,
                     out: list) -> None:
    """Whether this session wants a (re)titled stable AI title, and if so the
    job goes into `out`.

    Wanted when: there is a session and an anchor; the name is not one the
    person chose (`renamed` / `user` — never spend a call on it); the turn has
    started running or ended (`in_progress`, `needs_attention`, `done`,
    `blocked`, `archived`; a RUNNING session is titled at once, from the
    reader's first message, instead of waiting out its first turn) and is not a
    queued reply; and EITHER nothing is stored, or the
    reader has sent `TITLE_REFRESH_PROMPTS` more prompts since the stored one
    (`turns`), or the last attempt failed and `_RECAP_RETRY_S` has passed, or
    the SETTLE trigger: the turn has ended (`done`, `blocked`, `archived`) and
    the stored title predates the turn's prompt, so the reader need not wait
    three prompts for a title that follows the finished work. It runs once per
    turn: a title written mid-turn (the 3-prompt refresh) already covers it,
    except on the first turn, which settles once after its reply. A failure inside
    the cooldown holds every trigger off, so a broken CLI is not asked on each
    listing. Only the settle trigger waits `_RECAP_SETTLE_S` after the turn
    ended (the job carries a `due` until then; someone who answers inside a
    minute makes the refresh stale); the others ask at once. The current title handed to the model is the
    stored AI title, else the row's own (`title`: the first message line, a
    slash command, or Claude Code's `ai-title`)."""
    sid = task["session_id"]
    tail = rec["tail"] if rec else []
    anchor = str(tail[-1].get("anchor") or "") if tail else ""
    if not sid or not anchor or source in ("renamed", "user"):
        return
    folder = task["project"]
    path = task.get("path") or ""
    if not (status in ("in_progress", "needs_attention", "done", "blocked",
                       "archived")
            and reply != _QUEUED_REPLY and (folder or path)):
        return
    stored = tasks_store.session_ai_title(settings or {}, sid)
    prompts = int(rec.get("count") or 0) if rec else 0
    now = time.time()
    reply_at = float(rec.get("reply_at") or 0.0) if rec else 0.0
    said_at = float(tail[-1].get("at") or 0.0)
    reply_at = reply_at if reply and reply_at >= said_at else said_at
    # Settle: once per turn, and only when the stored title predates the turn's
    # prompt. A title written mid-turn (the 3-prompt refresh runs at once) has
    # already titled this turn. The FIRST turn is the exception: its title came
    # from the first message alone, so it settles once after the reply.
    first_title = stored is not None and stored["turns"] <= 1
    settle_due = (status in ("done", "blocked", "archived")
                  and stored is not None and bool(stored["text"])
                  and (stored["at"] < said_at
                       or (first_title and stored["at"] < reply_at)))
    due = 0.0
    if stored is not None:
        if stored["failed_at"] and now - stored["failed_at"] < _RECAP_RETRY_S:
            return
        existing = (not stored["text"] or stored["failed_at"]
                    or prompts < stored["turns"]  # scan record reset
                    or prompts - stored["turns"] >= TITLE_REFRESH_PROMPTS)
        if not (existing or settle_due):
            return
        if not existing and now - reply_at < _RECAP_SETTLE_S:
            # Wanted only because the turn ended: too fresh to ask. Reported
            # with its `due` time, neither queued nor marked seen;
            # `_recap_feed` keeps the earliest so the worker wakes the page
            # when it passes (an idle page has no listing to find it).
            due = reply_at + _RECAP_SETTLE_S
    fields = {"prompts": prompts,
              "current_title": (stored or {}).get("text") or title,
              "first_message": str(task.get("first_prompt") or "")}
    job = {"key": task["key"], "file": folder or os.path.dirname(path),
           "transcript": path, "session_id": sid, "for_uuid": anchor,
           "reply_at": reply_at, "stale_before": 0.0, "want_title": True,
           "turns": prompts, **fields}
    if due:
        job["due"] = due
    out.append(job)


_recap_due = 0.0  # epoch: the earliest settle window still open, 0 = none


def _job_seen(job: dict) -> tuple:
    """The dedupe mark for a job: the session, its turn anchor and reply time."""
    return (job["session_id"], job["for_uuid"], job["reply_at"])


def _recap_feed(wants: list, machine_busy: bool | None = None,
                full: bool = True) -> None:
    """Queue the turns one listing found wanting a recap (full or narrowed),
    each into its lane. Never blocks and never runs haiku.

    `machine_busy` is whether any row is `in_progress`; a narrowed listing can
    only raise it (it did not see every row), a full one sets it."""
    global _recap_seq, _recap_thread, _recap_busy, _recap_started, _recap_due
    with _recap_cond:
        if machine_busy is not None:
            _recap_busy = machine_busy if full else (_recap_busy or machine_busy)
        if len(_recap_seen) > _RECAP_SEEN_MAX:
            # Only a dedupe guard: the stored recap's `at >= reply_at` is the
            # real "already done" check, so forgetting costs at most a re-ask.
            _recap_seen.clear()
            # Jobs still waiting in a lane keep their mark, or the next
            # listing would queue them a second time.
            for lane in (_recap_heap, _recap_backfill):
                for _k, _s, queued in lane:
                    if not queued.get("due"):
                        _recap_seen.add(_job_seen(queued))
        pushed = False
        for job in wants:
            if job.get("due"):
                _recap_due = job["due"] if not _recap_due else min(_recap_due, job["due"])
                pushed = True  # the worker has something to wait for
                continue
            seen = _job_seen(job)
            if seen in _recap_seen:
                continue
            _recap_seen.add(seen)
            _recap_seq += 1
            lane = (_recap_heap if job["reply_at"] >= time.time() - _RECAP_FRESH_WINDOW_S
                    else _recap_backfill)
            if lane is _recap_backfill:
                job = dict(job, backfill=True)
            heapq.heappush(lane, (-job["reply_at"], _recap_seq, job))
            pushed = True
        if not pushed:
            return
        if not _recap_started:
            _recap_started = time.monotonic()
        if _recap_thread is None or not _recap_thread.is_alive():
            _recap_thread = threading.Thread(target=_recap_worker, daemon=True,
                                             name="tasks-recap")
            _recap_thread.start()
        _recap_cond.notify()


def _recap_drop_queue() -> None:
    """A listing with the flag OFF: nothing waiting should run once it is off.
    Flag-off listings are the common case, so empty lanes cost no lock."""
    global _recap_due
    if not _recap_heap and not _recap_backfill and not _recap_due:
        return
    with _recap_cond:
        _recap_due = 0.0
        # Queued but never asked: not "seen", so they can be asked later.
        for lane in (_recap_heap, _recap_backfill):
            for _, _, job in lane:
                _recap_seen.discard(_job_seen(job))
            lane.clear()


def _recap_next(now: float) -> tuple[dict | None, float | None]:
    """The next job to run at monotonic time `now`, or `(None, seconds to wait)`
    (`None` seconds: nothing queued, wait for a feed). Caller holds
    `_recap_cond`. The lane rules are in the block comment above."""
    global _recap_last_backfill
    if _recap_heap:
        return heapq.heappop(_recap_heap)[2], None
    if not _recap_backfill:
        return None, None
    if _recap_busy:
        return None, _RECAP_BACKFILL_GAP_S  # look again; a feed can also wake us
    ready = max(_recap_started + _RECAP_BACKFILL_DELAY_S,
                _recap_last_backfill + _RECAP_BACKFILL_GAP_S)
    if now < ready:
        return None, ready - now
    _recap_last_backfill = now
    return heapq.heappop(_recap_backfill)[2], None


def _recap_worker() -> None:
    """One haiku at a time for the life of the server: fresh turns first, then
    the throttled backfill (`_recap_next`). It also wakes the page when a turn's
    settle window closes (`_recap_due`), so the listing queues it on an idle
    page too."""
    global _recap_due, _recap_seq
    while True:
        try:
            job, wake = None, False
            with _recap_cond:
                while True:
                    job, wait = _recap_next(time.monotonic())
                    if job is not None:
                        break
                    if _recap_due:
                        left = _recap_due - time.time()
                        if left <= 0:
                            _recap_due = 0.0
                            wake = True
                            break
                        wait = left if wait is None else min(wait, left)
                    _recap_cond.wait(wait)
                if job is not None and job.get("backfill") and _recap_busy:
                    # A turn started since the lane was chosen: put it back.
                    _recap_seq += 1
                    heapq.heappush(_recap_backfill, (-job["reply_at"], _recap_seq, job))
                    job = None
                    _recap_cond.wait(_RECAP_BACKFILL_GAP_S)
            if wake:
                tasks_watch.notify()
            elif job is not None:
                _recap_run(job)
        except Exception:  # noqa: BLE001 — nothing may end the one worker
            logger.warning("tasks recap worker iteration failed", exc_info=True)


def _recap_run(job: dict) -> None:
    """One queued job: ask haiku for the session's stable AI title (stored by
    `_session_title`), then wake the Tasks page so the row re-titles. Only
    with `task_summary_titles_enabled` NOW, not when the job was queued; with
    it off the job is never asked and is un-marked so a later listing can queue
    it. Never raises."""
    agent = _agent_module()
    want_title = shell_prefs.task_summary_titles_enabled()
    if agent is None or not want_title:
        # Never asked: forget it was queued so a later listing can queue it.
        with _recap_cond:
            _recap_seen.discard(_job_seen(job))
        return
    try:
        stored = tasks_store.session_ai_title(tasks_store.settings_state(),
                                              job["session_id"])
        if (stored is not None and stored["text"] and not stored["failed_at"]
                and "turns" in job and stored["turns"] == job["turns"]
                and stored["at"] >= job["reply_at"]):
            return  # another job already produced this exact title
        started = time.time()
        title = sessions._session_title(
            agent, job["file"], job["session_id"], job["for_uuid"],
            job.get("transcript", ""),
            current=job.get("current_title", ""),
            first=job.get("first_message", ""),
            prompts_seen=int(job.get("prompts") or 0),
            started_at=started)
        failed = not title
    except Exception:  # noqa: BLE001 — a title nicety, never a fault
        logger.debug("tasks title failed for %s", job["session_id"], exc_info=True)
        return
    if failed:
        # Failed: forget it was asked, so a listing after `_RECAP_RETRY_S` can
        # queue it again (the stored failure holds it off until then).
        with _recap_cond:
            _recap_seen.discard(_job_seen(job))
        logger.warning("tasks title failed for session %s (turn %s); retry in %ds",
                       job["session_id"], job["for_uuid"], int(_RECAP_RETRY_S))
    tasks_watch.notify({job["key"], job["session_id"]})


def _reset_recaps() -> None:
    """Tests: forget the queues, the seen set and the throttle."""
    global _recap_busy, _recap_started, _recap_last_backfill, _recap_due
    with _recap_cond:
        _recap_due = 0.0
        _recap_heap.clear()
        _recap_backfill.clear()
        _recap_seen.clear()
        _recap_busy = False
        _recap_started = 0.0
        _recap_last_backfill = 0.0


def _row(task: dict, number: str, triage: dict, read: dict, now: float,
         busy: set[str], revived: list[str], parked: dict | None = None,
         queue: dict | None = None, queue_on: bool | None = None,
         chat_drafts: dict | None = None,
         bound_chips: dict | None = None,
         settings: dict | None = None,
         last_message: bool = False,
         recaps: list | None = None,
         pending: dict | None = None,
         summary_titles: bool = False,
         icons: dict[str, tuple[int, bool]] | None = None) -> dict:
    """One listing row. The tail parse only: three messages, and a count.

    `icons` is `_icon_faces()`, read once per listing: every task that WEARS
    a face (picked by hand, or starred and not removed — 2026-11-16), computed
    from its number RECORD (the project the number was minted in, plus a
    pick), never from this row's own project spelling — so the face cannot
    change between two listings of one task. A task that wears the ring is
    not in it.

    `parked` is `_parked_runs()` — every session whose live run is waiting on a
    card — computed once by the caller for the same reason `busy` is: it is one
    scan of the runs tree, and asking it per row would re-read every run dir once
    per task on the machine.

    `pending` is the other half of the same scan (`_hosted_runs`): sessions a
    live host is still holding background work for. It only ever sets the
    row's `background_jobs` caption — never the status. None (the
    single-row callers) reads as nothing pending.

    `busy` is `schedule.busy_sessions` over the WHOLE store, computed once by
    the caller — one of the three things that say a run is happening (see
    `_status`). Over the whole store rather than this task's
    own entries because a resume that forked is filed under the session it RAN
    in (`_entry_session` reads the answer first) while it still holds the
    session it NAMED busy, and that one is another row.

    `queue` is `_queue_lines()` — every task waiting on a busy folder, with its
    place in the line — computed once by the caller for the third time on this
    list of parameters and for the same reason: it is one scan of the runs tree
    and one pass over the scheduler's store, and it answers about tasks other
    than this one. None means nobody asked (the single-row callers below) or the
    project-queue flag is off, and the row then carries no queue fields at all.

    `queue_on` is the flag, read once by the caller. FLAG OFF IS MAIN, FIELD FOR
    FIELD: `queue_key` is a folder derivation only this feature has a use for,
    and resolving one per row — walking a task's ancestors looking for a `.git`
    — is work main never did. So it is `""` with the flag off, like every other
    queue field on this row, and the folder appears the moment the feature is
    turned on. None means "ask", for the single-row callers that have no listing
    to have read it in.


    `chat_drafts` is `drafts.list_chat()`, read once by the caller for the same
    reason `read` and the numbers are: it is one file, and asking it per row
    would open it once per task on the machine. Joined on the SESSION ID rather
    than the key, because that is what the composer keys on — a `pending:` row
    has no conversation to have been typed into, and a `new:<file>` draft has no
    row at all until its first send makes the session (design.md, "Chat draft
    key").

    `bound_chips` is `_bound_chips(task_drafts)` — the OTHER draft that can be
    about this conversation: a New task form somebody opened out of it and has
    not sent. Read once by the caller, like `chat_drafts`, and joined on the
    same session id. It fills two fields and nothing else: `bound_draft`, which
    names the draft row standing in for this one, and — only when the composer
    itself is empty — `draft`, so the row wears the chip either way. A chat
    draft WINS, because that one is literally sitting in this conversation's
    composer while the form is a message about to be scheduled into it.

    `settings` is `tasks_store.settings_state()` — the per-session model/effort
    record — read once by the caller for the same reason `read` is: it is one
    file, and asking it per row would open it once per task on the machine.
    None means nobody read it, and the row then answers off the task's own
    entries alone (`_row_settings`), which is what the three single-row callers
    below want: none of them draws a pill.

    `last_message` — whether the row carries the newest thing the user said —
    is True for the listing and False for the three single-row callers below,
    none of which reads the field. False leaves the key OFF the row entirely
    rather than sending a null, and the client reads an absent key as
    "nothing said". (Until 2026-09-20 this followed the `task_card_last_message`
    pref, an experiment that titled the row by that message; the pref is gone
    and the listing always carries the field now.)

    `revived` is an OUT parameter and the only one: a session whose archive
    record this row has just found stale is appended to it, and the caller does
    the write. Collected rather than written here because building a row is
    inside a per-task `try` that swallows IO errors — a failed write would cost
    the row instead of costing the filing."""
    rec = _scan(task["path"]) if task["path"] else None
    live, active, marked = _live(task["path"], now, task["session_id"])
    prompts = list(rec["tail"]) if rec else []
    # The transcript's prompts already include every scheduled message that
    # fired, so only the ones that never reached a session are added — and with
    # no transcript to read at all, every entry is a message the thread has to
    # supply itself rather than one the user loses.
    unfired = [e for e in task["entries"]
               if rec is None or str(e.get("state") or "") not in _IN_TRANSCRIPT]
    total = (rec["count"] if rec else 0) + len(unfired)

    # The tail of the merged thread can only be drawn from the last three
    # prompts and the unfired entries — a prompt outside that window cannot be
    # in the last three of a list it is in the same order as. Their ids follow
    # from the total, whatever else is below them.
    merged = _merge(prompts, task["entries"])
    # …AND THE SEND THAT HAS NOT REACHED DISK YET, as the newest message in it
    # (`_fold_sent_mark`, which explains when it is already there and drops
    # itself). It is added to the WHOLE merged thread, before the tail is cut,
    # for the same reason `live` is decided there: `_status`, `_speaker` and the
    # row's own `failed` flag all read the whole list, and a send visible to the
    # preview but not to the status would be a row that shows the words and says
    # the task is done.
    #
    # `total` counts it, so the message ids below still number from the end —
    # and the id it takes is the id the transcript's own prompt takes when it
    # lands, because by then it IS that message and the count has not moved.
    if task.get("sent") and _fold_sent_mark(merged, task["sent"]):
        total += 1
    # A run that has already reported its verdict does not keep the row In
    # Progress off its own closing transcript records: the queue card in the
    # corner says finished within seconds of the result row, and this page
    # saying In Progress for the rest of the 45-second liveness window was the
    # two surfaces disagreeing about one run. Decided off the WHOLE merged
    # thread, before the tail is cut, and spent by everything below that reads
    # `live` — the status, the newest chat message's turn, and the row's own
    # `live` flag — so the row cannot half-agree with itself. See
    # `_verdict_outvotes_live` for why a genuinely new turn is safe.
    # `active` rides along because it is the tie-breaker the bug demanded:
    # a transcript still being written to meaningfully after the verdict is a
    # session that kept working, and only the verdict's own echo is set aside.
    #
    # …AND A SEND IS NOT AN ECHO (`marked`, Bugbot PR #1163). This rule discounts
    # TIMESTAMPS: it exists because a finished run's closing records look like a
    # pulse, and the only thing it is entitled to set aside is the transcript's
    # own vote. The mark is not that vote — it is the page that sent the message
    # saying it sent it, a fact no reading of the file can outrank. Both windows
    # are 15 seconds, so without this a follow-up typed into a task whose
    # scheduled run had just reported would have been suppressed for the mark's
    # entire life, and the row would have sat on `done` until the registry row
    # landed — which is the exact lag the mark exists to close.
    #
    # `marked` is the mark's STATE, not the branch `_live` took, so this holds
    # across the registry catching up mid-send as well — see its docstring.
    if live and not marked and _verdict_outvotes_live(merged, active):
        live = False
    # …and a turn the usage limit ended is over too, however fresh the failure
    # row it ended on. See `_limit_outvotes_live`: without this the row read In
    # Progress and wore the failed ring at the same time, and the board put a
    # task that cannot move until the window resets into the lane for work that
    # is happening.
    if live and _limit_outvotes_live(merged):
        live = False
    # BEFORE the cut, from the whole set: the one fact about the future that the
    # three-message window cannot be trusted to hold. See `_next_run`.
    next_run, next_run_entry, next_run_repeats = _next_run(task["entries"])
    tail = merged[-_LISTING_MESSAGES:]
    # The tail's dicts ARE the merged list's dicts (a slice shares them), so the
    # liveness this writes onto the newest chat message is visible to the status
    # derivation below, which reads the whole thread.
    _turn_of_newest_chat(tail, live,
                         dead=_dead_turn(prompts, task["session_id"], live))
    for offset, message in enumerate(reversed(tail)):
        message["message_id"] = tasks_store.format_message_id(total - offset)
    _mark_unread(tail, task["key"], read)

    newest = tail[-1] if tail else None
    # DOES THE FILING STILL STAND? Asked once, here, and spent by both the
    # status and the speaker below so they cannot read the task as archived and
    # not-archived in the same row. A record the thread has overtaken is not
    # merely ignored — its session id goes into `revived`, and the caller drops
    # it from disk. See `_revived`.
    record = _archive_record(task["session_id"], triage)
    filed = record is not None
    filed_at = _filed_at(record) if record is not None else 0.0
    # A SESSION-LESS TASK IS FILED BY KEY (`tasks_store.archived_at`, stashed
    # by `_collect`): a failed spawn that never minted a session has no triage
    # record to carry the filing, and without this the Archive gesture on its
    # red row did nothing visible. Same revival rule either way — `revived`
    # carries the session id for a triage filing and the TASK KEY for a key
    # filing (a session-less key is always `pending:`-prefixed, so the caller
    # tells them apart by prefix and drops the right record).
    key_filed = (not filed and not task["session_id"]
                 and float(task.get("key_filed_at") or 0.0) > 0)
    if key_filed:
        filed = True
        filed_at = float(task["key_filed_at"])
    if filed and _revived(merged, filed_at):
        filed = False
        if not _adopted(task):
            revived.append(task["key"] if key_filed else task["session_id"])
    # Which message the status is reading off — asked once here so the row's
    # `failed` flag and its `status` cannot be reading two different runs.
    speaker = _speaker(merged, filed)
    # TWO times, because "recent" is two questions here and one number could
    # only answer them by lying to one of them.
    #
    # `active` is the last thing that actually HAPPENED in this session, and
    # nothing that has not happened may enter it. `ran_at` is when a message ran
    # (a caught-up run is news today, whatever day it was due) and 0.0 until it
    # does; `at` is the due time, which never moves and can be in the FUTURE
    # (see `_entry_at`).
    if newest is not None:
        active = max(active, newest["ran_at"] or 0.0)
    # The row's `happened_at`: `active` as it stands HERE — the newest thing
    # that actually ran or was written, 0.0 when nothing has — before the two
    # fallbacks below let a due time or a creation stamp stand in for it. The
    # desk (current_apps.observe) reads this and only this to decide whether a
    # task finished under an app since the app was last opened: a message due
    # tomorrow has not happened, and a task merely asked for has not either.
    # `last_active` cannot serve — for a task with nothing behind it, it is the
    # due time, so the List sorts a future message near the top — and two
    # attempts to lean on it anyway (a wall-clock stamp, then a max over it)
    # each broke on exactly that (Bugbot ×2, 2026-09-07).
    happened = active
    if not active and task["entries"]:
        # Nothing has run and there is no transcript to date: what happened is
        # that the message was ASKED for, and `created` is when. Deliberately
        # not `_entry_at` — a due time is the other question, below — and `or
        # 0.0` because `epoch` answers None for a stamp it cannot read, while
        # every time on this row is a float and 0.0 is how it says "never".
        active = tasks_store.epoch(task["entries"][-1].get("created")) or 0.0
    # The sort's question: the List is read newest-first. A task that has
    # HAPPENED is dated by what happened — activity in the past outranks any
    # scheduled message (Akshil, 2026-12-07: a Done session with a pending
    # "Continue after usage limit" due Dec 31 read "in 24d" and left the
    # reader's recent work). Only a task with nothing behind it is dated by
    # what is coming, so a message scheduled for tomorrow sits near the top
    # where it can be seen BEFORE it fires — and never by a message that will
    # not run (cancelled, skipped: a called-off comeback keeps its due time).
    if happened:
        surfaced = happened
    else:
        dated = next((m for m in reversed(merged)
                      if m["state"] not in _NEVER_RUNS), None)
        surfaced = max(active, (dated["at"] or 0.0) if dated is not None
                       else 0.0)
    if not surfaced and task["entries"]:
        surfaced = _entry_at(task["entries"][-1])
    web_place = _in_browser_profiles(task)
    prs = [] if web_place else _row_prs(task["session_id"], rec, settings,
                                        persist=not _adopted(task))
    title, source = _title(task, rec, task["first_prompt"],
                           tasks_store.session_title(settings or {},
                                                     task["session_id"]))
    if summary_titles and source not in ("renamed", "user"):
        # STABLE AI TITLES: the app's own haiku title (`_title_candidate`)
        # names the row once it exists — a name the person chose still wins.
        # Flag off, the title above is untouched.
        ai_title = tasks_store.session_ai_title(settings or {}, task["session_id"])
        if ai_title and ai_title["text"]:
            title, source = ai_title["text"][:200], "ai"
    # WHAT THIS RUN IS WAITING ON, asked once here so the row's `status`, its
    # `blocked_reason` and its `attention` line cannot describe three different
    # states of the same run. Keyed by the session id: a task with none (a
    # `pending:<entry>` row, whose message has not started a conversation yet)
    # has no run to be parked, which is what the empty key would otherwise
    # accidentally match.
    waiting = (parked or {}).get(task["session_id"]) if task["session_id"] else None
    # The flags this task's runs are launched with — see `_row_settings`. Both
    # "" for a task that never chose, which is most of them.
    model, effort = _row_settings(task, settings)
    backend = _row_backend(task, settings)
    # WHERE IN THE LINE, asked once here for the same reason `waiting` is: the
    # status, the position and the name of the task in front have to describe one
    # state of one folder. `{}` for a task nobody said was queued, which is every
    # task with the flag off.
    queued = (queue or {}).get(task["key"]) or {}
    if queue_on is None:
        queue_on = project_queue.enabled()
    # The card's two summary facts, asked once here for the same reason `queued`
    # is: they are about this task's own entries, and the row is where those
    # are. Flag off costs one branch and nothing else.
    waiting_count, blocking = _queue_summary(task, now) if queue_on else (0, False)
    # THE LEADER ENTRY OF A ROW THAT HAS NO CONVERSATION YET, and who asked for
    # it. Both read once here, off this task's own entries, and both "" for a
    # task with a session — that row is a chat already, and has a transcript to
    # be found by. See the two fields below.
    #
    # …EXCEPT `entry_id` ON A SESSION ROW THAT A SCHEDULED MESSAGE STARTED
    # (`_minting_entry`): the page-side `fused.tasks` API holds a task by the
    # `pending:<entry>` key `create` answered, and when the row rekeys onto its
    # session the entry id is the one name both keys share. `entry_origin`
    # stays pending-only, so the shell's chat/scheduled split is unchanged.
    pending_id = tasks_store.pending_entry(task["key"])
    entry_id = pending_id or _minting_entry(task)
    entry_origin = _leader_origin(task, pending_id) if pending_id else ''
    bot = _entry_bot(task, entry_id)
    # A live session host still holding background work for this conversation
    # (`_hosted_runs`). NOT a status — see `_status` rule 2 — only a badge.
    # Same key rule as `waiting`.
    held = (pending or {}).get(task["session_id"]) if task["session_id"] else None
    background = _background_jobs(held)
    status = _status(merged, filed, task["session_id"], live, busy,
                     parked=waiting is not None, queued=bool(queued))
    # THE NEWEST MESSAGE THE USER SENT — one line of it — or None for a task
    # nothing has been said in. Asked once, here, after the status, because a
    # queued row is titled by the message in the line (`_last_message`), and
    # read twice below: as `last_message` and as the clock `last_reply` is
    # measured against. Off the whole merged thread, not the cut tail, so it
    # can never name a message the tail dropped.
    said = _last_message(merged, queued=status == "queued", now=now)
    failed = _failed(speaker)
    # THE ONE FAILURE THAT IS NOT A FAULT. Read off the message the status is
    # reading off, so the reason and the lane cannot describe different runs.
    limited = speaker is not None and bool(speaker.get("limited"))
    # The New task form bound to this conversation, if there is one — same
    # keying as `waiting` above and for the same reason: a row with no session
    # has nothing a draft could be bound TO, and "" must not match.
    bound = ((bound_chips or {}).get(task["session_id"]) or {}
             if task["session_id"] else {})
    row = {
        "key": task["key"],
        "task_id": number,
        # THE TASK'S FACE (task icons, 2026-11-10; always on since 2026-11-23):
        # which of the 299 glyphs this row wears, from its number record — see
        # `_icon_faces`. None on a task that wears the ring (not starred and
        # never given one, or its icon removed — 2026-11-16) and while it has
        # no number. `icon_picked`: the user gave it that face by hand, so it
        # shows even with the favourites switch off (`_icon_face`).
        **_icon_face(icons, task["key"]),
        # THE RAIL CARD'S STAR, and whether that favourite is the one expanded
        # card (`tasks_store.favourite_of`). Global, so every row answers.
        "starred": bool(task.get("starred")),
        "starred_open": bool(task.get("starred_open")),
        # When it was starred (`tasks_store.favourite_at`): the rail's
        # favourites stand newest star first. None unstarred.
        "starred_at": task.get("starred_at"),
        # THE LEADER ENTRY BEHIND A TASK THAT HAS NO CONVERSATION YET, and ""
        # for every task that has a session. A `pending:<entry>` row is a chat
        # whose first message is still waiting: there is no transcript to open
        # and no session id to open it with, so the entry id is the only handle
        # a client has on it — it is what the chat is re-entered by, what Skip
        # names (`api_queue_skip`'s `{entry_id}`), and what cancel writes
        # against. Lifted out of the key rather than left for the client to
        # slice, because the key REKEYS onto the session the moment the leader
        # runs (§5) and a reader that parsed it would be parsing a shape that
        # had moved.
        #
        # ALSO SET on a session row whose conversation a scheduled message
        # started (`_minting_entry`) — the id its `pending:` key carried, kept
        # across the rekey so a page holding that key can find the row again.
        # "" for a chat-born session.
        "entry_id": entry_id,
        # WHO ASKED FOR THE WORK BEHIND A ROW THAT HAS NOT RUN — `"chat"` for a
        # message a composer queued through admission (`api_queue_admit` stamps
        # it and nothing else does), `""` for one somebody SCHEDULED from the
        # calendar or the New task form. The two are the same row shape and a
        # very different thing to a reader: one is a conversation waiting to
        # start and belongs in a list of chats, the other is a job with a date
        # on it and does not. `""` for every task that has a session, which is
        # already a chat and already listed as one.
        "entry_origin": entry_origin,
        # THE BOT THAT STARTED THIS TASK (its id, bots/bot.py `build`), "" for
        # every other row. Read off the entry the row is keyed by while pending
        # and the one that minted its session after — `entry_id` either way —
        # so the tag survives the rekey. The bot's panel lists its tasks by it.
        "bot": bot,
        # Canonicalized on the way out, like every other fs path this server
        # hands the shell: the frontend's path helpers are forward-slash-only.
        "project": canonical_fs_path(task["project"]),
        "target": canonical_fs_path(task["target"]),
        # The page a folder target opens as — "" unless it is an app
        # (`_task_entry`). The shell's door prefers it over the folder.
        "entry": canonical_fs_path(_task_entry(task["target"])),
        # The canvas this task is on (`{env, name, file}`), None for every
        # other row. The shell's door lands on the canvas page, node selected,
        # chat on this session (`_task_canvas`).
        "canvas": _task_canvas(task["target"] or task["project"]),
        "session_id": task["session_id"],
        "title": title,
        "title_source": source,
        # First line of Claude's newest reply to THIS turn, "" while it has
        # not come, `Queued` on a row still in the line — see `_last_reply`.
        # The List row prints it, grey and italic, after the title; the Board
        # card's hover says the same.
        "last_reply": _last_reply(rec, status, said),
        # Every PR this session touched, oldest first (`_row_prs`).
        "prs": prs,
        # The branches this task's work sits on (`_row_branches`): what the
        # Detailed view's branch chip prints, here so the search can find a
        # task by it in every view.
        "branches": [] if web_place else _row_branches(rec, prs),
        # The web chat's profile and site (`_web_of`, D1742), None otherwise.
        "web": task.get("web"),
        # Deferred by §12 — Claude Code stores no summary, so filling this needs
        # an LLM call. Read from the entry so a store that grows the field later
        # starts working without a change here.
        "description": _description(task),
        # WHICH CLAUDE THIS TASK'S RUNS USE and how hard it thinks — "" for the
        # overwhelming majority, which chose neither. Not drawn anywhere: it is
        # what the side peek's composer opens on, so a task set up with a model
        # shows that model instead of whatever the folder last used, and a chat
        # whose reader has moved a pill shows what they moved it to
        # (`_row_settings`).
        "model": model,
        "effort": effort,
        # WHICH AGENT runs this task — "claude" | "copilot" | "codex" | "gemini", never ""
        # (D2: the backend is fixed at the first turn and every surface names it). The
        # recorded choice, else the root the transcript sits under, else the
        # entries, else Claude — see `_row_backend`.
        "backend": backend,
        # Over the WHOLE merged thread, not the three-message tail: "is anything
        # running in this task?" and "is every message filed away?" are both
        # questions about all of it, and a run pushed out of the window by two
        # later occurrences is exactly the run that must not be lost.
        "status": status,
        "failed": failed,
        # WHY it is not moving, in one word, for the two statuses that need one.
        # The Blocked lane holds a run that broke and a run parked on a card, and
        # "Blocked" alone cannot tell the reader which button to reach for —
        # Retry for the first, Open for the second (Akshil, 2026-09-03: "for fail
        # retry, for block a reason"). "" for every task that is neither, which
        # is most of them.
        "blocked_reason": (
            waiting["reason"] if waiting is not None
            # `usage_limit` BEFORE `failed`, because it is the same run
            # described more usefully: the button is not Retry, it is nothing —
            # the continuation is already scheduled and `resumes_at` says when.
            # NEVER OVER A RUNNING TURN: `limited` is read off the last
            # completed speaker, so it stays true for the whole of the comeback
            # turn (and any new turn) until a fresh reply lands — a running row
            # must not read "paused" (Bugbot, de311131b). A limited session
            # whose folder is held reads `queued`, and is still paused: the
            # reason stays (Bugbot, 358864c30).
            else "usage_limit" if limited and status in ("blocked", "queued")
            else ("failed" if failed or status == "blocked" else "")),
        # WHEN A BLOCKED RUN PICKS ITSELF BACK UP — the CONTINUATION the chat
        # scheduled at the reset the CLI reported (PR #1107), and that entry
        # alone (`_comeback_at`). The task's next run of any kind was the wrong
        # clock: an unrelated message due sooner made this row promise the plan's
        # window reopened at a time that had nothing to do with the plan. 0.0
        # when nothing is scheduled (the comeback was cancelled, or the POST that
        # made it failed) and 0.0 for every task that is not waiting on a clock,
        # which is how every other absent time on this row reads.
        "resumes_at": _comeback_at(task["entries"]) if limited else 0.0,
        # The one line under the title on a needs-attention row: which tool, and
        # what it wants to do ("Bash · rm -rf build"). None whenever nothing is
        # waiting — the row draws the sub-line off this, so an empty object would
        # be a caption with nothing in it.
        "attention": ({"tool": waiting["tool"], "summary": waiting["summary"]}
                      if waiting is not None else None),
        "live": live,
        # A live session host is still holding background work for this
        # conversation — a `run_in_background` Bash, a background Agent, a
        # Monitor (`_hosted_runs`): `{count, run_id, jobs: [{id, title, agent}]}`,
        # or None. A badge, never a status: the status reads the messages as
        # before (`_status` rule 2) and stays `done`; the UI draws it In Progress
        # (tasks-lib `liveJobRow`). `run_id` +
        # `jobs[].id` are exactly what the agent's `task_stop` action takes.
        # None on every row built without the scan (the single-row answers
        # pass no `pending`).
        "background_jobs": background,
        # UNSENT TEXT SITTING IN THIS TASK'S COMPOSER — `{preview, updated_at}`
        # or None, which is what the `✎ Draft` chip and its tooltip are drawn
        # from. A join and not a second poll: the chip has to appear and vanish
        # live, and this row already travels down the changes long-poll every
        # time anything about the task moves (design.md, "Joins"). Only the
        # PREVIEW rides along — one line — because the draft itself belongs in
        # the composer the user left it in, and a listing that carried every
        # unsent message on the machine would be paying transcript-sized costs
        # for a badge.
        # …OR THE FORM BEING WRITTEN INTO IT, when the composer itself is empty
        # (Akshil, 2026-09-12). A task draft bound to this session is unsent
        # words about this conversation just as much, and it has no row of its
        # own to wear a chip — so this row wears it, everywhere, the Cards wall
        # included. One field, one question for every view: is there anything
        # unsent here.
        # …and `kind` says WHICH of the two it is, because the two are two
        # different presses (Bugbot, PR #1126, 2026-09-12). The thread's leading
        # draft line quotes this preview, and a `"chat"` preview is words in
        # this conversation's composer — pressing it opens the chat and there
        # they are. A `"form"` preview is a New task card bound to this session,
        # which holds the time, the repeat rule and the model as well as the
        # words, so that press reopens the card instead. Spelled by the store
        # rather than inferred from `bound_draft` by the page: one fact, one
        # place, and no second rule to go stale the first time a row carries
        # both kinds at once.
        #
        # ONE SOURCE, BOTH KINDS. A bound form reads as its session's chat draft
        # now (`drafts.chat_view`, "one record, two doors") — the composer shows
        # and edits the same words — so the join below answers for both and the
        # old second branch here, which built a preview out of `bound` when the
        # chat half had nothing, would be a second way of saying what the chat
        # half already says. `bound` is still read, for `bound_draft` beneath.
        "draft": _chat_draft(task["session_id"], chat_drafts),
        # WHICH FORM IS BEING WRITTEN INTO THIS CONVERSATION — the bound task
        # draft's id, or "" for the overwhelmingly common row with none. It is
        # not drawn: it is what the composer's Schedule hop reopens, so pressing
        # Schedule in a chat that already has an unsent form comes back to THAT
        # form rather than minting a second one (shell/Scheduled `?new=1`).
        "bound_draft": bound.get("id", ""),
        "unread": _unread_count(task, total, unfired, read),
        # WHEN THIS TASK BEGAN — the EARLIEST clock it has (`_place`, which
        # explains the choice at length): the scheduled entry's `created`, else
        # the transcript's first record. It is the one time on this row that
        # never moves — `last_active` climbs on every write, and `order` beside
        # it switches source when a transcript appears. The Cards wall ordered by
        # it for a while; it now takes the List's order (shell/tasks-lib
        # sortByLane), and the field stays on the row as the one fixed clock.
        # 0.0 for a row that has neither a transcript nor an entry to date, the
        # way every other absent time on this row reads.
        "started": task.get("started") or 0.0,
        "last_active": surfaced,
        "happened_at": happened,
        "message_count": total,
        # The next run, and the entry it belongs to — `min(at)` over every
        # pending entry, not over the window below. 0.0 / "" when the task has
        # nothing pending, which is how every other absent time on this row
        # reads (`last_active`, a message's `ran_at`). See `_next_run`.
        "next_run": next_run,
        "next_run_entry": next_run_entry,
        # ...and whether that run is an occurrence of a repeating template —
        # the chip's repeat glyph. False when nothing is pending.
        "next_run_repeats": next_run_repeats,
        # THE FOLDER THIS TASK EDITS (`project_queue.queue_key`) — what the
        # client groups by. "" for a task whose project is nothing the queue will
        # gate (no path at all, the user's home, the filesystem root) and ""
        # WITH THE FLAG OFF, which is the point: resolving it walks a task's
        # ancestors looking for a `.git`, once per row, and main never did that.
        # Two tasks on two files in one repo share it; a worktree keys on itself
        # and not on the repo it was cut from.
        "queue_key": project_queue.queue_key(task["project"]) if queue_on else "",
        # WHERE IN THE LINE, 1-based — and 0 for every task that is not queued,
        # which is how every other absent number on this row reads. Only ever
        # non-zero alongside `status == "queued"`; the client prints it only
        # after reading the status, so the two cannot contradict each other.
        "queue_position": queued.get("position", 0),
        # WHO IS IN FRONT: the number of the task holding this folder
        # ("TASK-041"), and its title when we can name it. Both "" when the
        # holder is something the listing cannot name — a run started outside
        # this app, a task whose number has not been allocated — and the client
        # falls back to "behind a run in this folder" rather than printing a
        # blank.
        "queue_ahead": queued.get("ahead", ""),
        "queue_ahead_title": queued.get("ahead_title", ""),
        # …AND WHERE "behind TASK-041" GOES WHEN IT IS CLICKED: the holder's own
        # session and target, which is the pair every thread link in this app is
        # built from (tasks-lib `taskHref`). Both "" for a holder with no
        # session yet — a run that has not published one, a claimed message that
        # has not spawned — and the client then prints the name unlinked.
        "queue_ahead_session": queued.get("ahead_session", ""),
        "queue_ahead_target": queued.get("ahead_target", ""),
        # The holder's own TASK key — a `pending:<entry>` for a run that has not
        # named its session yet — so "behind TASK-0xx" can still be a link to
        # that chat while the pair above is still empty.
        "queue_ahead_key": queued.get("ahead_key", ""),
        # Does this task's work go out the moment the folder frees? True for a
        # skipped task (`schedule.set_priority`, which Skip and Run-now write)
        # and for a held answer, which is always at the head.
        "queue_priority": bool(queued.get("priority")),
        # HOW MANY MESSAGES OF THIS TASK'S ARE WAITING — the card's own summary
        # line ("2 messages waiting"), counted here because the row is the only
        # place that has the entries. Every kind of waiting message counts: the
        # ones the chat queued and the ones somebody scheduled are the same
        # thing to a reader looking at a card. 0 for a task with nothing due,
        # and 0 with the flag off like every other queue field on this row.
        "queue_waiting": waiting_count,
        # DOES THE COMPOSER HAVE TO SHUT? True only for a message somebody
        # SCHEDULED into this conversation (no `origin`), which is the one the
        # chat cannot order itself against — the scheduler is about to send it
        # into this very session, and a line typed over it is two messages
        # racing into one run. A message the chat itself queued is that
        # conversation's own next line and never blocks it (Akshil,
        # 2026-09-12). See `_queue_summary`.
        "queue_blocking": blocking,
        # "cli" / "sdk-cli" / `None` — see `_place`'s own comment and
        # `_PULSE_FIELDS`'s. `.get`, not `[...]`: a draft row (built by the
        # separate draft-row function, never through `_place`) never gets an
        # `"entrypoint"` key set on `task` at all, and this must not KeyError
        # on one.
        "entrypoint": task.get("entrypoint"),
        # Newest first, which is how every list in this feature reads.
        "messages": list(reversed(tail)),
    }
    if last_message:
        # The peek header's hint and every view's title line read it — see
        # `said` above for where it is decided.
        row["last_message"] = said
    if summary_titles:
        # `task_summary_titles_enabled` only: the key is ABSENT with the flag
        # off. The client then titles the row by `title` alone.
        row["title_mode"] = "summary"
        if recaps is not None and not _adopted(task):
            _title_candidate(task, rec, status, row["last_reply"], settings,
                             title, source, recaps)
    return row


def _minting_entry(task: dict) -> str:
    """The entry whose run STARTED this task's session, or "".

    A session row's `entry_id`: the one message that was `pending:<id>` before
    this conversation existed — it opened a fresh session (no `session_id` of
    its own, no `follow_of` leader) and its run landed in this one
    (`claude_session_id`). Earliest by id (ids sort by due time) if a store
    somehow holds two. "" for a chat-born session, which never had a pending
    key to carry over."""
    session = str(task.get("session_id") or "")
    if not session:
        return ""
    ids = sorted(
        str(e.get("id") or "") for e in task["entries"]
        if not str(e.get("session_id") or "")
        and not str(e.get("follow_of") or "")
        and str(e.get("claude_session_id") or "") == session)
    return ids[0] if ids else ""


def _entry_bot(task: dict, entry_id: str) -> str:
    """`bot` off the entry `entry_id` names (schedule.create's `bot`): "" when
    there is no entry id, the entry carries none, or it is not among this
    task's entries."""
    if not entry_id:
        return ""
    for entry in task["entries"]:
        if str(entry.get("id") or "") == entry_id:
            return str(entry.get("bot") or "")
    return ""


def _leader_origin(task: dict, entry_id: str) -> str:
    """`origin` off the entry a `pending:<entry>` row is keyed by — the LEADER,
    not the newest message, because the leader is the one that decides what kind
    of thing this row is: a chat whose first line queued (`"chat"`, stamped by
    `api_queue_admit` and by nothing else), or a message somebody scheduled
    (absent, which is main's field for field).

    "" for a leader that is not among this task's entries, which can only happen
    if it was cancelled out from under the row between collection and here."""
    for entry in task["entries"]:
        if str(entry.get("id") or "") == entry_id:
            return str(entry.get("origin") or "")
    return ""


def _queue_summary(task: dict, now: float) -> tuple[int, bool]:
    """`(how many of this task's messages are waiting, must its composer shut)`.

    **Waiting** is the same three-part test the line itself applies
    (`queue_manager.reconcile`) minus the folder: pending, and due — by
    `_queue_at`, so a
    message Run now was pressed on counts from that moment rather than from next
    Tuesday. Without the folder because this is a count of MESSAGES, not a place
    in a line: a task with two queued sends says "2 messages waiting" whether or
    not the second one is in a folder anybody is holding, and the card would
    otherwise have to count the entries client-side to say so.

    **Blocking** is the older question, and it is `origin` that finally answers
    it. Before the queue, a pending entry aimed at this conversation shut its
    composer — the scheduler was about to send it into this very session, and a
    line typed over it is two messages racing into one run. Under the queue a
    chat's own send is ADMITTED first and takes its place in the order, so
    nothing it queues can race anything: those entries carry `origin: "chat"`
    and never block. What is left is the message somebody SCHEDULED into this
    session from the calendar or the Tasks page, which the chat still has no way
    to order itself against — so it still shuts the box, exactly as it did
    before (Akshil, 2026-09-12).

    NO DUE FILTER on that half, deliberately: a chat holding next Tuesday's
    message is every bit as blocked as one holding the next thirty seconds' (the
    rule the client has always applied, `sched/scheduled.schedPendingHere`), and
    the two halves of this answer are two different questions about one set of
    entries. Aimed at THIS session by either spelling — the id the entry names
    and the id its run landed in — for the reason `schedPendingHere` reads both.
    """
    session = str(task["session_id"] or "")
    waiting, blocking = 0, False
    for entry in task["entries"]:
        if str(entry.get("state") or "") != schedule.PENDING:
            continue
        due = _queue_at(entry)
        if due and due <= now:
            waiting += 1
        if (session and not str(entry.get("origin") or "")
                and session in (str(entry.get("session_id") or ""),
                                str(entry.get("claude_session_id") or ""))):
            blocking = True
    return waiting, blocking


def _chat_draft(session_id: str, chat_drafts: dict | None) -> dict | None:
    """One row's `draft` field: the preview of the unsent text in its composer,
    or None. `None` and "an empty draft" are the same thing — the store never
    keeps an empty one — so the client has exactly one question to ask.

    `kind` says WHERE these words are, and both answers come out of this one
    join now. `chat_drafts` is the chat half as a reader sees it
    (`drafts.chat_view`), which carries a stored chat record for every composer
    that is holding something AND a synthesized one for every session whose
    words are in a New task form bound to it — the latter marked `bound_draft`,
    which is the whole of the difference. So `"chat"` is text in this
    conversation's composer and opening the chat is the press for it; `"form"`
    is that card, which holds the time, the repeat rule and the model beside the
    words, and the press reopens it (see `_row`). A session that has both keeps
    them apart: the stored record wins, and `bound_draft` on it is `""`."""
    if not session_id or not chat_drafts:
        return None
    record = chat_drafts.get(session_id)
    if not record:
        return None
    line = drafts.preview(record.get("text"))
    rows = record.get("attachments") or []
    if not line and not rows:
        return None
    return {"preview": line,
            "kind": "form" if record.get("bound_draft") else "chat",
            "updated_at": float(record.get("updated_at") or 0.0)}


# What a task draft's row calls itself where a real task names its lane. A
# draft has no derived status — nothing has run, nothing is booked — and
# `upcoming` is the honest one of the six: design.md puts drafts in the Board's
# Upcoming lane ("an unfinished thing is the most upcoming thing") and the
# List's when-column reads `Draft` off `state`, not off this. `kind` and
# `state` are what tell the two apart; `status` is what keeps every view that
# already switches on the six lanes working without learning a seventh
# (Akshil, 2026-09-11).
_DRAFT_STATUS = "upcoming"

#: What a draft with nothing to call itself is called. A draft row has to be
#: clickable — it is the ONLY way back into the modal (design.md, "Reopen
#: path") — so it can never render as a blank line.
_UNTITLED_DRAFT = "Untitled draft"

#: ...and the same for a chat nobody has sent yet. Different word because it is
#: a different way back in: a task draft reopens the modal, an unsent chat
#: opens the folder's conversation with the composer already holding the text.
_UNTITLED_CHAT = "Untitled chat"

#: How long a draft row's title may be. Shorter than `drafts.PREVIEW_MAX` (the
#: chip's tooltip, which is allowed a whole line) because this is a TITLE, and
#: it sits in the same column as a task's — a draft that printed 120 characters
#: there would be the one row on the page setting its own width
#: (Akshil, 2026-09-11).
_DRAFT_TITLE_MAX = 80


def _draft_title(text, fallback: str) -> str:
    """A draft row's title: the first non-empty line of what was typed, clipped
    to `_DRAFT_TITLE_MAX`, else `fallback`. `drafts.preview` already answers the
    first half of that (and clips to its own, larger, bound), so this only has
    the tighter cut to make."""
    line = drafts.preview(text)
    if len(line) > _DRAFT_TITLE_MAX:
        line = line[:_DRAFT_TITLE_MAX - 1].rstrip() + "…"
    return line or fallback


def _draft_row(ident: str, record: dict, number: str = "",
               face: dict | None = None) -> dict:
    """One task draft as a listing row.

    THE SAME FIELD SET AS `_row`, deliberately and in full: the List, the Board
    and the changes long-poll all read one row shape, and a row missing half of
    it would make every one of them test for a kind before touching a field.
    What differs is what a draft actually is — no messages and nothing that has
    happened (`happened_at` 0.0 — the desk must not read an unfinished form as
    work that finished under an app).

    NEVER A SESSION-BOUND DRAFT (Akshil, 2026-09-12). The composer's Schedule
    button hops out of a chat that may already have run, and the task being
    written is a message INTO that thread — a thread with a row of its own. That
    draft is therefore not listed at all: `_draft_rows` skips it before reaching
    here, the conversation's row wears the `✎ Draft` chip instead
    (`_bound_chips`), and the form is reopened by the same hop rather than by a
    row. So every row this builder makes belongs to nobody, and `session_id`
    below is always "" in practice — emitted anyway because one row shape is one
    row shape.

    IT DOES HAVE A NUMBER. Round 1 printed `task_id: ""` here on the reasoning
    that a number is minted when a task becomes real; round 2 reversed that,
    because the number is how a person NAMES the thing ("what happened to
    TASK-118?") and a draft they have been typing into for ten minutes is
    already a thing they can name. `draft:<id>` is allocated through exactly
    the path `pending:<entry-id>` uses and is rekeyed forward onto
    `pending:<entry-id>` when the draft is scheduled, so the number the row
    showed while it was a form is the number it keeps once it is a task
    (design.md, "Round 2"; Akshil, 2026-09-11). A SESSION-BOUND draft is the
    one exception and it never gets this far: the number already exists, on the
    session, so nothing is allocated for it and nothing is moved when it is
    scheduled (`_draft_numbers`, and the schedule router's own rekey guard).

    The three fields `_row` has no use for — `draft_kind`, `cwd` and `file` —
    are carried by BOTH draft kinds rather than by whichever needs them, for
    the same reason the rest of the set is: one row shape, tested once.

    `form` is the WHOLE stored draft, which is the one field here that is not
    about drawing the row: clicking a draft row reopens the modal on it, and
    the modal needs every field back, not a summary. It is small — one form —
    and fetching it separately would mean a request between the click and the
    modal, which is exactly the pause the feature exists to remove.
    """
    # A NAME TYPED INTO THE CARD'S HEAD wins over the words' first line
    # (drafts.TASK_FIELDS `name`, 2026-11-09).
    title = str(record.get("name") or "").strip() or str(record.get("title") or "").strip()
    if not title:
        title = _draft_title(record.get("description"), "")
    target = str(record.get("target") or "")
    # THE FOLDER THE FORM POINTS AT, which is the only answer a row here can
    # have: a draft that belongs to a conversation is not a row (see the
    # docstring), so there is never a session's project to prefer over it.
    place = tasks_store.project_of(_workdir(target))
    created = float(record.get("created_at") or 0.0)
    updated = float(record.get("updated_at") or 0.0)
    return {
        "key": drafts.task_key(ident),
        # ALLOCATED, and allocated under `draft:<id>` so it can be moved onto
        # `pending:<entry-id>` by one `tasks_store.rekey` the moment the form
        # is scheduled. "" only when the state dir is unwritable, which is the
        # same "" every other row falls back to.
        "task_id": number,
        # A draft can wear a face picked by hand (2026-11-16); never a
        # star's — only a started chat can be starred.
        **(face or _icon_face(None, "")),
        "draft_id": ident,
        "kind": "draft",
        # WHICH composer this draft belongs to. The two are opened by different
        # clicks — a task draft reopens the New task modal, a chat draft opens
        # the folder's conversation — and the row is the only thing that knows
        # which (Akshil, 2026-09-11).
        "draft_kind": "task",
        "state": "draft",
        "project": canonical_fs_path(place),
        "cwd": canonical_fs_path(place),
        "target": canonical_fs_path(target),
        # The raw thing the draft was pointed at, file or folder, BEFORE
        # `_workdir` resolved it to a project. The modal reopens on this.
        "file": canonical_fs_path(target),
        # THE CONVERSATION THIS FORM IS A MESSAGE TO — always "" here, because
        # a bound draft is not listed (see the docstring). Read off the record
        # rather than written as a constant so this stays the row's own answer
        # and not a claim about the caller.
        "session_id": str(record.get("session_id") or ""),
        "title": title or _UNTITLED_DRAFT,
        "title_source": "draft",
        "description": str(record.get("description") or ""),
        # WHAT THIS FORM IS SET TO — the same two fields `_row_settings` carries
        # for a real task, read off the draft's own record because that is where
        # a half-filled New task form keeps them (`drafts.TASK_FORM_FIELDS`).
        # "" for a form that has not touched either picker, which is most.
        "model": _display_model(str(record.get("model") or "")),
        "effort": str(record.get("effort") or ""),
        # The agent the form picked, "" when it has not (the picker's own
        # default then speaks) — the one row where "" is honest.
        "backend": str(record.get("backend") or ""),
        "status": _DRAFT_STATUS,
        "failed": False,
        "blocked_reason": "",
        "attention": None,
        "live": False,
        "background_jobs": None,
        # The chat half of the store keys on a session, and a draft has none.
        # Present anyway so one row shape answers one question.
        "draft": None,
        # A draft is never the row being stood in FOR — it is the stand-in.
        # Present for the same one-row-shape reason as the field above.
        "bound_draft": "",
        "unread": 0,
        # WHEN: a draft has none, and null is the difference between "runs at
        # no particular time" (an immediate task, which has a time) and "has
        # not been given one yet". The List's when-column prints `Draft` here.
        "when": None,
        # The row's clock, and there is only one honest source for it: when the
        # form was started. `at` alongside `started` because the two names are
        # already both in use on this page's rows and a draft answers the same
        # for each.
        "at": created,
        "started": created,
        "created_at": created,
        "updated_at": updated,
        # THE NEWEST EDIT, so the Upcoming lane sorts a draft by when it was
        # last touched. `_row_order` reads this and nothing else once the
        # status ranks tie, which is what puts a draft being typed at the top
        # of the lane where the person who is typing it can see it.
        "last_active": updated or created,
        # Nothing has HAPPENED — see the docstring. `current_apps.observe`
        # reads this field and must not put an app on the desk over a form.
        "happened_at": 0.0,
        "message_count": 0,
        "next_run": 0.0,
        "next_run_entry": "",
        "next_run_repeats": False,
        "messages": [],
        # The modal's way back in. See the docstring.
        "form": dict(record),
    }


def _new_chat_draft_row(key: str, record: dict, number: str = "",
                        face: dict | None = None) -> dict:
    """One UNSENT CHAT as a listing row — a draft keyed `new:<file>`.

    Round 1 gave this key no row: it names no session, so there was nothing for
    the `✎ Draft` chip to hang off. That was the wrong way round. A person who
    has typed half a message into a folder they have never chatted in has
    exactly the same unfinished thing as one who has half-filled the New task
    modal, and the only surface that remembered it was the composer they would
    have to find again. So it is a row, with the folder as its project and its
    first line as its title, and clicking it opens that folder's chat with the
    composer already holding the text (design.md, "Round 2").

    THE SAME FIELD SET as `_draft_row` and `_row`, with a draft's answers: no
    session (there is none until the first send — and a send does not take this
    row's number with it either: a saved draft outlives every send made from
    the same folder, `_settle_new_chats`), no messages, nothing that has
    happened.

    `form` IS THE HOP'S SETTINGS WHEN THERE ARE ANY, and null when there are
    none. It used to be null always, on the reasoning that a chat draft is text
    and attachments and there is no form to reopen — true until the Schedule hop
    stopped minting a `draft:<id>` and started editing THIS record
    (design-drafts-one-record.md, §1). A person who pressed Schedule on an
    unsent chat, set it for Friday and went back is looking at this row, and
    without the time on it the row reads as an ordinary half-written message
    rather than as something booked for Friday. Same field as `_draft_row`
    carries and read the same way (`row.form.when`, `row.form.repeat`); `when`
    on the row itself stays null on both, which is how the List knows to print
    `Draft` in its when-column.
    """
    raw = drafts.new_chat_file(key)
    folder = _workdir(raw)
    project = tasks_store.project_of(folder)
    updated = float(record.get("updated_at") or 0.0)
    line = drafts.preview(record.get("text"))
    rows = record.get("attachments") or []
    form = record.get("form") or {}
    return {
        "key": key,
        "task_id": number,
        **(face or _icon_face(None, "")),
        # There is no `draft:<id>` behind this one — the store keys it on the
        # folder. "" rather than the key so a client testing `draft_id` cannot
        # send this to the task-draft routes, which would 400 on the shape.
        "draft_id": "",
        "kind": "draft",
        "draft_kind": "chat",
        "state": "draft",
        "project": canonical_fs_path(project),
        "cwd": canonical_fs_path(project),
        # A chat opens on the FILE when the key named one — that is where the
        # person was looking — and the project is still the folder above it,
        # which is the rule every other row's target follows (`_place`).
        "target": canonical_fs_path(raw or project),
        "file": canonical_fs_path(raw),
        "session_id": "",
        "title": _draft_title(record.get("text"), _UNTITLED_CHAT),
        "title_source": "draft",
        "description": "",
        # Present for the same one-row-shape reason as the fields above, and ""
        # for the same honest reason: a chat nobody has sent yet has no run to
        # have been launched with a model, and no session to have recorded one.
        "model": "",
        "effort": "",
        "backend": "",
        "status": _DRAFT_STATUS,
        "failed": False,
        "blocked_reason": "",
        "attention": None,
        "live": False,
        "background_jobs": None,
        # THIS row's chip is about itself. Every other row joins its draft off
        # the session id; this one IS the draft, so the join is the identity.
        "draft": ({"preview": line, "updated_at": updated, "kind": "chat"}
                  if (line or rows) else None),
        "bound_draft": "",
        "unread": 0,
        "when": None,
        # One clock, because the store keeps one: a chat draft has no
        # `created_at` (it is a single upsert keyed on the folder, not a form
        # with a birth), so `updated_at` answers every time on this row. That
        # also puts it at the top of Upcoming while it is being typed, which is
        # where the person typing it can see it.
        "at": updated,
        "started": updated,
        "created_at": updated,
        "updated_at": updated,
        "last_active": updated,
        "happened_at": 0.0,
        "message_count": 0,
        "next_run": 0.0,
        "next_run_entry": "",
        "next_run_repeats": False,
        "messages": [],
        # The hop's settings, or null — see the docstring. `updated_at` rides
        # along inside it for the same reason it does on a task draft's form:
        # `tasks-lib.draftUpdatedAt` reads it as one of its three sources.
        "form": dict(form, updated_at=updated) if form else None,
    }


def _draft_numbers(task_drafts: dict, chat_drafts: dict) -> dict[str, str]:
    """TASK numbers for every draft, allocating what is missing.

    `tasks_store.ensure_ids` and nothing else — the same call, the same file
    and the same allocate-once promise the listing's `_numbers` uses, because
    the whole point is that the number a draft shows is the number its task
    will keep. The project each draft is numbered in is the FOLDER it is
    pointed at, which is what `_workdir` resolves and what both row builders
    above print.

    Over EVERY draft, never the `only` subset: `ensure_ids` hands numbers out
    in the order it is given them, so numbering a narrowed set would let the
    changes endpoint allocate in a different order than the listing does.

    Sorted by when the draft was started, the same `order` the listing passes,
    so a backfill over a store that predates numbering reads in the order the
    drafts were actually typed. Degrades to no numbers on an unwritable state
    dir, exactly like `_numbers`: blank numbers, never a lost page.

    `reproject=True` is the ONE way this differs from `_numbers`, and it is the
    one thing a draft has that a task does not: a folder the user can still
    change. The number is allocated at the first keystroke, under the folder the
    modal opened on — change the folder afterwards and the number allocated in
    the old project rode along into the new one, which is how a list of
    TASK-001…015 came to show a TASK-202. A draft's number belongs to the
    project it points at NOW, so the store drops the old mapping and allocates
    afresh (`tasks_store.ensure_ids`); the old number stays spent, a gap in the
    project it was minted in. Nothing is renumbered once the draft is scheduled
    — that rekey onto `pending:` is what fixes it for good (Akshil,
    2026-09-11). `new:<file>` chat drafts carry their file IN the key and so can
    never move, which is why one flag covers both kinds here.

    A SESSION-BOUND TASK DRAFT IS NOT NUMBERED AT ALL, and that absence is the
    point (Akshil, 2026-09-12). Such a draft is a message being written INTO a
    conversation that already has a number, and the reported bug was exactly
    that a second one got minted: exit the modal, reopen the draft, press
    Schedule, and the task the reader had been watching as TASK-118 came back as
    TASK-119 in a session of its own. Such a draft has no row of its own to put
    a number on either (`_draft_rows` skips it; the session's row wears the
    chip), so nothing on the page goes blank — what does not happen is an
    allocation. `ensure_ids` is never told about the key, so `reproject` cannot
    spend anything under it either.
    """
    items = []
    for ident, record in task_drafts.items():
        if record.get("session_id"):
            continue  # the session holds this task's number — see the docstring
        target = str(record.get("target") or "")
        items.append((drafts.task_key(ident),
                      tasks_store.project_of(_workdir(target)),
                      float(record.get("created_at") or 0.0)))
    for key, record in chat_drafts.items():
        if not drafts.is_new_chat_key(key):
            continue  # a chat draft on a real session is a chip, not a row
        items.append((key,
                      tasks_store.project_of(_workdir(drafts.new_chat_file(key))),
                      float(record.get("updated_at") or 0.0)))
    if not items:
        return {}
    try:
        return tasks_store.ensure_ids(items, reproject=True)
    except OSError:
        return {}


def _bound_chips(task_drafts: dict) -> dict[str, dict]:
    """`{session-id: {id, preview, updated_at}}` — the New task form somebody
    opened out of a conversation and has not sent yet, keyed by that
    conversation.

    THE WHOLE OF WHAT A BOUND DRAFT DOES TO THIS LISTING (Akshil, 2026-09-12).
    Such a draft gets no row of its own (`_draft_rows`) and no number
    (`_draft_numbers`) — it is the next message of a task that already has both
    — so the only trace of it is here: the session's own row, otherwise exactly
    as it always was, grows `bound_draft` (which form) and, when that
    conversation's composer is empty, `draft` (the preview the red `✎ Draft`
    chip prints). Nothing is hidden, nothing stands in for anything, and a
    click on the row opens the chat like every other session row; the way back
    into the form is the composer's Schedule hop, which reopens it by id.

    THE PREVIEW IS THE DRAFT'S FIRST LINE, title before description: the title
    is what the reader named this thing and what the chip's tooltip should say,
    and the description's first line is the fallback for a form that has only
    been typed into. The same one line and the same clipping every other draft
    preview uses (`drafts.preview`).

    NEWEST WINS when two forms name one session — a shape nothing produces
    today (the hop reopens the form that is already bound) but one an old store
    could hold. Deterministic beats first-seen: a dict order is not an answer.
    """
    out: dict[str, dict] = {}
    for ident, record in task_drafts.items():
        session = str(record.get("session_id") or "")
        if not session:
            continue
        # A WORDLESS FORM IS NOT A DRAFT (2026-09-15). Emptying the composer on a
        # bound session now clears the words and KEEPS the form's settings
        # (`drafts._put_bound`), so a record here can hold a time and a model and
        # nothing anybody typed — and a `✎ Draft` chip over that would point at a
        # composer the reader would find empty. Same answer `drafts.chat_view`
        # gives through the other door.
        if not (str(record.get("title") or "").strip()
                or str(record.get("description") or "").strip()
                or record.get("attachments")):
            continue
        updated = float(record.get("updated_at") or 0.0)
        if session in out and out[session]["updated_at"] >= updated:
            continue
        line = (drafts.preview(record.get("title"))
                or drafts.preview(record.get("description")))
        out[session] = {"id": str(ident), "preview": line,
                        "updated_at": updated}
    return out


# How many run dirs (newest first) one settle pass reads. The run that created
# the session a `new:<file>` key is waiting for is by construction a recent one
# — the draft is the message that started it — and nothing prunes RUNS, so the
# tail of that tree is months of dead runs. Deliberately the same order of
# magnitude as `_PARKED_SCAN_LIMIT` and agent.py's own `_LIVE_SCAN_LIMIT`.
_NEW_CHAT_SCAN_LIMIT = 60


def _settle_new_chats(chat_drafts: dict, task_drafts: dict) -> bool:
    """Walk a STRANDED draft TASK number onto the session the send that SPENT
    it created. True if anything moved.

    TWO KEY SHAPES, one rule. A session-less composer used to draft only under
    `new:<file>`; it can also send out of a TASK DRAFT now, and the key it tags
    that run with is then the draft's own `draft:<id>` (`drafts.task_key`).
    Both shapes are rows with a number of their own, both stop being a row when
    the send spends them, and in both the number has to follow the session the
    send makes — so both are read here, under the same hands-off rule: a key
    whose RECORD still exists (a saved chat draft, a task draft still in the
    drafts store) is not this function's to touch. The composer DELETEs the
    task draft's record as it sends, so the number moves on the first build
    after that delete has landed; a build that gets there first just asks
    again.

    A SEND NEVER TOUCHES A SAVED DRAFT (blocker, 2026-09-16). This used to
    `delete_chat` the record too, and that was the truth while the composer
    autosaved on every keystroke: the record WAS the message going out, and the
    transcript took the words over in the same tick. The composer autosaves
    nothing now (caef75eb1, `ui/Composer.tsx` — "a send just sends"), so a
    `new:<file>` record exists only because the reader ASKED for one — "Save as
    draft" in the leave guard, or Schedule → Continue — and a send is not an
    answer to that question. Type, leave, save as draft, come back, type
    something else, send: the saved Upcoming row and its number both stand, and
    the session the send makes gets a number of its own. So a key that still
    HAS a record is not settled here at all. What is left for this to settle is
    the NUMBER ALONE — a `new:<file>` key that carries one in `task_ids` with
    no record behind it, the row the reader was watching left on a key nothing
    reads again.

    THE SEND NAMES ITS OWN DRAFT, and nothing here infers it. A chat with no
    session drafts under `new:<file>` and is numbered under that key; the first
    send creates the session, and a number with no record left to hold it has
    to follow that session or it is stranded for good. So the
    composer's session-less send puts the key it is spending in the start
    request (`protocol/run-controller.ts`, `draft_key`), `agent._start` writes
    it into `meta.json` verbatim before it spawns anything, and this reads it
    back. The draft key is a RECEIPT written by the process that spent it,
    which is the one thing about that send nobody has to guess at.

    WHY NOT THE TARGET. The first build of this matched a run to a draft by
    "same file, and `resumed_from` is empty" — a first-ever run on that
    folder — and every OTHER way a folder gets its first run passes those same
    two guards: a scheduled task's first fire (`schedule.py::_send` →
    `claude_spawn.spawn_helper` → `agent._start`), a `new_task_each_run` entry,
    canvases.py's own spawn. Any of them would have taken the number off a chat
    the reader was still typing into — and, in the build that still deleted,
    the unsent words with it (review, 2026-09-12). None of them sends a
    `draft_key`, so none of them can claim a number now.

    (The four rounds before that asked the CLIENT which session its own send
    created, and each answer was an inference with a gap — a send that threw, a
    refusal that never left `idle`, a Back before the id landed — that left the
    move owed to whichever session id turned up next. Tagging the run is not
    that: the page is not saying which session it made, it says which draft
    it spent, which it knows at the moment it spends it.)

    WHERE IT RUNS. `agent.py` is a TEMPLATE — outside the package's import
    graph by design (SPEC PY-15), so it cannot call `tasks_store` or `drafts`
    at the moment it learns the id — and a chat's own run is started and polled
    in an executor subprocess, never in this process. The nearest thing the
    server has to that moment is the build below: it is the only reader of the
    number, it already scans this tree for parked runs, and it runs BEFORE
    `_numbers` allocates, so the session this settles is still unnumbered when
    it gets here. Latency is one listing (the changes long-poll the chat itself
    holds, in practice).

    TWO GUARDS BESIDES THE KEY:

    * **A record, and this key is not ours.** A `new:<file>` key with a saved
      draft behind it — or a `draft:<id>` key whose task draft is still in the
      store — is a row the reader put there on purpose; its number is that
      row's, not the send's. Excluded before the tree is read at all, so no
      tagged run can claim it however old or new the save is.
    * **A session id, or nothing happens.** A run that never got one (`_start`
      failed, the CLI died before its first row) has nothing to carry the
      number to. Asked again on the next build.
    """
    records = {key for key in chat_drafts if drafts.is_new_chat_key(key)}
    # …AND THE TASK DRAFTS UNDER THE KEY THE LISTING FILES THEM BY. A record in
    # the task store means the row is still there to wear its own number, on
    # exactly the reasoning the chat half is read for. `list_all()` keys the
    # task section by id, so it is spelled back into a listing key here rather
    # than each candidate being spelled the other way round.
    records |= {drafts.task_key(ident) for ident in task_drafts}
    # A RECORD MEANS HANDS OFF, and the records are read here only to say which
    # keys this must not touch. Nothing under a key the reader saved moves: not
    # the words, not the number, not on any later build. What is left is the
    # number with no record behind it, and the numbers store is the only place
    # that is written down — which is why this read is not gated on `records`
    # being non-empty (review perf note, 2026-09-12): gating it there would
    # skip exactly the case this function exists for. One small json file, read
    # before anything decides to touch the runs tree.
    # A key stamped SPENT (`tasks_store._apply_rekey`) has already been settled
    # by an earlier build — its send landed in a session that was already
    # numbered some other way, so there is nothing left to move — and must not
    # be asked again: `task_ids()` never drops a spent record (it is the
    # high-water mark), so without this exclusion every later build would
    # re-find it, re-run the loop below, and re-notify forever (bugbot / live
    # repro, 2026-09-15 — the `gone` key that pinned a composer shut).
    waiting = {
        key for key, rec in tasks_store.task_ids().items()
        if (drafts.is_new_chat_key(key) or drafts.task_draft_id(key))
        and not rec.get("spent") and key not in records
    }
    if not waiting:
        return False  # nothing unsent is numbered: no reason to read the tree
    agent = _agent_module()
    runs = getattr(agent, "RUNS", "") if agent is not None else ""
    if not runs:
        return False
    try:
        names = sorted(os.listdir(runs), reverse=True)[:_NEW_CHAT_SCAN_LIMIT]
    except OSError:
        return False  # no runs tree yet: nothing has ever chatted here
    moved = False
    for name in names:
        if not waiting:
            break  # every key settled; the older runs have nothing to say
        run_dir = os.path.join(runs, name)
        meta_path = os.path.join(run_dir, "meta.json")
        try:
            with open(meta_path, encoding="utf-8") as fh:
                meta = json.load(fh)
        except (OSError, ValueError):
            continue  # one unreadable run, not an unsettled draft for ever
        if not isinstance(meta, dict):
            continue
        # VERBATIM ON BOTH SIDES. The key is stored unnormalised on purpose
        # (`drafts.chat_key`, `chatDraftKey`) and rides the request untouched,
        # so this is a string comparison and never a path one: a run tagged for
        # another key — or for a key some earlier run already settled — is not
        # this draft's send.
        key = str(meta.get("draft_key") or "")
        if key not in waiting:
            continue
        # The session this run MADE. `_run_sessions` answers both spellings —
        # the one it resumed and the one the CLI minted — and a tagged run has
        # no `resumed_from` by construction (the composer tags only a send with
        # no session id), so subtracting it is belt and braces rather than a
        # second guess.
        ids = _run_sessions(agent, run_dir, meta) - {
            str(meta.get("resumed_from") or "")}
        if not ids:
            continue  # no id minted yet (or ever): ask again next build
        session_id = sorted(ids)[0]
        try:
            number_moved = tasks_store.rekey_moved(key, session_id)
        except OSError:
            # A read-only state dir costs the number's continuity and nothing
            # else. Same posture as `_numbers` and the schedule router's own
            # rekey: the listing still answers.
            continue
        waiting.discard(key)
        # NOTIFY ONLY ON A REAL CHANGE. `rekey_moved` stamps a no-op key spent
        # the first time it is seen (so `waiting`, above, excludes it from
        # then on) but that stamp alone is not news to any client — the
        # session already had its number, and nothing in the listing reads
        # differently than it did a moment ago. Without this check every build
        # that still found the key (before the `waiting` exclusion took effect
        # on the NEXT build) called notify unconditionally, and the changes
        # long-poll it wakes rebuilt the listing, re-ran this same settle, and
        # notified again — the loop that pinned a composer shut (bugbot / live
        # repro, 2026-09-15).
        if number_moved:
            moved = True
            # The number changed hands: the old key stops answering to it and
            # the session wears it. The chat holding the changes long-poll
            # hears it now rather than on its next full pass.
            tasks_watch.notify({key, session_id})
    return moved


def _draft_shaped(only: frozenset | set) -> bool:
    """Could ANY of these keys name a draft row?

    `_draft_rows` emits exactly two key shapes: `draft:<id>` for a task draft
    and `new:<file>` for a chat that has never been sent. A session key never
    reaches it — a chat draft filed under a real session is a CHIP on that
    session's own row (`_chat_draft`, off the `chat_drafts` the build already
    holds), not a row of its own.

    So a narrowed build asking about anything else has no draft row to find,
    and running the draft half anyway cost it `ensure_ids(reproject=True)` —
    a write-shaped pass under the task_ids lock — on every `/api/tasks/changes`
    poll about an unrelated session. The full build (`only is None`) never
    takes this door.
    """
    return any(key.startswith(("draft:", drafts.NEW_CHAT_PREFIX)) for key in only)


def _draft_rows(only: frozenset | set | None = None,
                chat_drafts: dict | None = None,
                task_drafts: dict | None = None) -> list[dict]:
    """Every draft as a row — task drafts AND unsent new chats — narrowed to
    `only` when the caller is the changes endpoint.

    `chat_drafts` and `task_drafts` are `drafts.list_all()`, read once by the
    caller for the same reason the row join reads the chat half once: it is
    ONE file, and between the row join, the row build and the numbering it was
    being asked three times per listing. Read here when the caller has no copy,
    so the function still answers on its own.
    """
    if only is not None and not _draft_shaped(only):
        return []
    if task_drafts is None or chat_drafts is None:
        loaded_task, loaded_chat = drafts.list_all()
        if task_drafts is None:
            task_drafts = loaded_task
        if chat_drafts is None:
            chat_drafts = loaded_chat
    numbers = _draft_numbers(task_drafts, chat_drafts)
    icons = _icon_faces()
    # Which sessions this machine has ERASED — read at most once per build, and
    # only when a bound draft is actually seen, because it is a file read and
    # nearly every listing has nothing bound at all. See the skip below.
    erased: set[str] | None = None
    rows = []
    for ident, record in task_drafts.items():
        key = drafts.task_key(ident)
        if only is not None and key not in only:
            continue
        # A DRAFT BOUND TO A SESSION IS NOT A ROW (Akshil, 2026-09-12). It is
        # the next message of a conversation that already has one, and the
        # conversation's row is the one the reader knows — its title, its lane,
        # its number, its place in the list. So nothing is emitted here and
        # nothing is hidden anywhere: the session's row simply grows the red
        # `✎ Draft` chip (`_bound_chips`, joined in `_row`), and the way back
        # into the form is the composer's Schedule hop, which reopens THIS
        # draft rather than minting another (shell/Scheduled `?new=1`).
        #
        # Round 3 built it the other way — a draft row wearing the session's
        # identity, with the session's own row held back — and that row was a
        # second thing to read, took the conversation off the Cards wall (a
        # wall of transcripts, which a draft has none of), and made a click on
        # it open a modal where every other session row opens the chat
        # (bugbot, PR #1126).
        #
        # …UNLESS THE CONVERSATION IS GONE. `forget_session` does not remove a
        # number, it stamps the mapping `erased` and keeps it as a reservation,
        # and the row it belonged to is off the page for good — so a draft still
        # naming it has nothing left to wear its chip and would be invisible,
        # with its words unreachable. The erase itself drops such a draft
        # (`drafts.delete_bound`), so this is the answer for the two stores that
        # can still hold one: a draft written between that gesture's two writes,
        # and any older store left bound by a build that only unbound. An
        # ordinary row again, blank-numbered until `_draft_numbers` can mint it
        # one (review, 2026-09-12).
        bound = drafts.bound_session(record.get("session_id"))
        if bound:
            if erased is None:
                try:
                    erased = tasks_store.erased()
                except OSError:
                    erased = set()
            if bound not in erased:
                continue
        rows.append(_draft_row(ident, record, numbers.get(key, ""), _icon_face(icons, key)))
    for key, record in chat_drafts.items():
        if not drafts.is_new_chat_key(key):
            continue
        if only is not None and key not in only:
            continue
        rows.append(_new_chat_draft_row(key, record, numbers.get(key, ""), _icon_face(icons, key)))
    return rows


# ONE SPELLING OF FABLE on the way out. The chat picker and the New task card
# used to offer a pinned full id ("claude-fable-5-1") beside the alias naming the
# same model; the pinned row is gone (Akshil, 2026-09-18), but entries booked and
# chats recorded under it are not. Rows carry this pair so the side peek's
# composer can OPEN on it, and a value no picker lists any more opens a blank
# pill — so the row says the word the menus now use. Only the display is folded:
# what `schedule._send` hands `--model` is still the entry's own string, which
# the CLI accepts exactly as it always did.
_FABLE_ID = re.compile(r"^claude-fable([-.].*)?$", re.I)


def _display_model(model: str) -> str:
    """A stored model id said the way the pickers offer it. Anything that is not
    a Fable spelling — including "" — comes back untouched."""
    return "fable" if _FABLE_ID.match(model or "") else model


def _row_settings(task: dict, settings: dict | None) -> tuple[str, str]:
    """(model, effort) for one row — THE CONVERSATION'S OWN RECORD first, the
    task entry's stored setting behind it.

    The record (`tasks_store.session_settings`) is what the app itself wrote
    when it launched a run or when the reader moved a pill, so it is the only
    source that can describe a chat somebody changed mid-thread. The entry is
    the answer for the window BEFORE that: a task created in the New task card
    and not yet run has a model it was set up with and no conversation to have
    recorded one (`_run_settings`).

    PER FIELD, like everything else about this pair: a chat that recorded only
    an effort keeps the model its entry named. Both "" for the overwhelming
    majority, which chose neither — and "" is the load-bearing answer, because
    it is what leaves the composer's own default speaking.
    """
    model, effort = _run_settings(task)
    if settings is None or not task["session_id"]:
        return _display_model(model), effort
    rec_model, rec_effort = tasks_store.session_settings(
        settings, task["session_id"])
    return _display_model(rec_model or model), rec_effort or effort


def _row_backend(task: dict, settings: dict | None) -> str:
    """Which agent backend this task belongs to, as the row states it.

    THE RECORD LEADS: `session_settings.json` carries `backend` from the spawn
    that started the conversation (D2). Below it, THE ROOT the transcript was
    found under (`_collect` files it on the task) — the authority for every
    session that predates the record, and for a transcript the host wrote
    before `_start` recorded anything. Below that, the newest entry naming one
    (a `pending:<entry>` row has no transcript and no record, only the message
    the New Task card scheduled). "claude" for everything else: every
    pre-existing session is a Claude session, and the row never says "".
    """
    if settings is not None and task["session_id"]:
        recorded = tasks_store.session_backend(settings, task["session_id"])
        if recorded:
            return recorded
    if task.get("backend") in agent_roots.BACKENDS:
        return task["backend"]
    for entry in reversed(task["entries"]):
        value = str(entry.get("backend") or "").strip()
        if value in agent_roots.BACKENDS:
            return value
    return agent_roots.DEFAULT_BACKEND


def _run_settings(task: dict) -> tuple[str, str]:
    """(model, effort) the task's ENTRIES were set up with, or "" for a task
    that never chose. `_row_settings`'s fallback half.

    THE ENTRY IS THE TRUTH UNTIL THE FIRST RUN. `schedule._send` hands
    `entry["model"]` / `entry["effort"]` straight to
    `claude_spawn.spawn_helper`, which hands them to `claude --model` /
    `--effort` (`agent._claude_argv`), so for a task that has not run yet there
    is no gap between "what the task is set to" and "what the run will use" —
    and nothing else to ask, since the conversation does not exist. From the
    first run on, the conversation records what it actually launched with and
    that record leads (`_row_settings`): a reader who moves a pill mid-chat has
    changed the chat, not the task's booked messages.

    WHY THE ROW CARRIES THEM AT ALL, when the design says the card asks and the
    list stays quiet (NewJobModal's own note): nothing here DRAWS them. They are
    for the side peek, whose composer is a real chat — and a chat with no
    opinion handed to it opens on the GLOBAL Claude preference
    (`agent._defaults` → `_global_defaults`, ~/.claude/settings.json), which is
    the right answer for a chat somebody opened by hand and the wrong one for a
    task that was set up with a model of its own. The peek showed a reader
    settings they had not chosen (Akshil, 2026-09-18).

    NEWEST FIRST, and PER FIELD. A task is a thread and a thread can hold
    several scheduled messages; the newest that names a setting is the one a
    reader is about to act on — the same rule `_description` takes over the same
    list. Per field rather than per entry because an entry that pinned only the
    effort must not wipe a model an earlier one pinned; that is also how
    `agent._defaults` fills its own two fields.

    "" IS A REAL ANSWER and the load-bearing one. It means "this task has no
    opinion", which is what leaves the chat's own detection speaking for every
    conversation that never went through the New task card. Answering "sonnet"
    here would pin every hand-typed chat on the machine to a model nobody chose.
    """
    model = effort = ""
    for entry in reversed(task["entries"]):
        model = model or str(entry.get("model") or "").strip()
        effort = effort or str(entry.get("effort") or "").strip()
        if model and effort:
            break
    return model, effort


def _description(task: dict) -> str:
    for entry in reversed(task["entries"]):
        text = str(entry.get("description") or "").strip()
        if text:
            return text
    return ""


def _mark_unread(messages: list[dict], key: str, read: dict) -> int:
    """Set each message's `unread` flag; return how many were unread.

    A message is unread when it has HAPPENED and has not been marked read.
    Something still waiting for its time has no response to have missed, so a
    task scheduled for tomorrow does not sit there claiming a notification.

    Nothing is unread until the store has been through its one-time baseline
    (`tasks_store.initialize`, stamped by the listing below): before that,
    "unread" would mean "exists", which is a badge on every message ever
    written."""
    if not tasks_store.initialized(read):
        for message in messages:
            message["unread"] = False
        return 0
    count = 0
    for message in messages:
        happened = message["state"] not in (
            "pending", "sending", "cancelled", "skipped")
        message["unread"] = happened and not tasks_store.is_read(
            read, key, message["message_id"])
        if message["unread"]:
            count += 1
    return count


def _unread_count(task: dict, total: int, unfired: list[dict],
                  read: dict) -> int:
    """How many of a task's messages are unread, WITHOUT reading the whole
    thread.

    Arithmetic, not enumeration: every message is unread unless it has been
    marked read, or it has not happened yet. The first is counted from the read
    store, the second from the scheduled entries (the only messages that can be
    in the future — a typed one is in the past by definition). Clamped at zero
    because the two counts can overlap on a message that was marked read and
    then cancelled, which is a real sequence and not worth a whole-thread parse
    to resolve exactly. The Show-more endpoint is exact."""
    if not tasks_store.initialized(read):
        return 0  # the day-one baseline has not been stamped yet
    waiting = sum(1 for entry in unfired
                  if _entry_state(entry) in ("pending", "cancelled", "skipped"))
    return max(0, total - tasks_store.read_count(read, task["key"], total)
               - waiting)


# Which rows the listing puts at the top, ahead of recency. Two ranks and then
# everybody, because there are exactly two kinds of row a person has to DO
# something about (Akshil, 2026-09-03: "in list view they should be at top").
#
# Recency is the right order for a page you READ, and the wrong one for a page
# you WORK: a run parked on a permission card at 6am is the single most urgent
# row on the machine and, sorted by activity, sinks below every chat typed
# since. So the two ranks that want hands come first — the parked one above the
# broken one, because the parked run is still burning a session — and inside
# every rank the page's one honest question is still recency.
#
# The client sorts the LIST for itself (tasks-lib.LIST_ORDER, which ranks all six
# statuses); this is the order the rows arrive in, which is what a reader of the
# raw endpoint and the sidebar's projection see, and what every tie inside a
# client rank falls back to.
_SORT_RANKS = ("needs_attention", "blocked")


def _row_order(row: dict) -> tuple:
    """The listing's order: attention first, then blocked, then newest."""
    status = str(row.get("status") or "")
    rank = _SORT_RANKS.index(status) if status in _SORT_RANKS else len(_SORT_RANKS)
    return (rank, -float(row.get("last_active") or 0.0))


# --------------------------------------------------------------- the snapshot
#
# WHO BUILDS THE LISTING, AND WHEN. The listing is derived from disk — every
# transcript on the machine, the stores, the runs tree — and that is the right
# model: the sources of truth are files other processes write, and nothing
# here can own them, only choose when to read them. What went wrong (the
# 2026-10-04 diagnostics bundle) was reading them ON THE REQUEST THREAD, once
# per request, under a lock that serialized without sharing: a build is tens
# of milliseconds warm, but it is hundreds of small file opens, and when the
# host was swapping one build took 55 seconds, five request threads queued
# behind it to each run the SAME build again, and the 4 s health probe timed
# out behind them — the server looked dead for a listing nobody needed fresh.
#
# So the build has ONE owner. `warm` builds the first snapshot at startup and
# then, when the change watcher is running (tasks_watch), hands the job to a
# builder thread (`_builder_loop`) that rebuilds on every watcher bump and on a
# floor timer, coalesced: bumps that land during a build fold into exactly one
# build after it. Requests read the snapshot — zero I/O on the request path —
# after waiting a BOUNDED moment for it to catch up with the generation they
# asked at (`_await_snapshot`): on a healthy machine that is the 65 ms rebuild
# already in flight, so a listing is never stale by more than one build; on a
# swapping machine the bound trips and the previous snapshot is served, which
# is a listing a few seconds old instead of a page that freezes.
#
# The build's side effects (settling draft numbers, clearing a revived
# session's archive record, the day-one read baseline, `current_apps.observe`
# pruning what it does not see) now run on one thread, which is the other half
# of the fix: five concurrent builds were five concurrent writers of the same
# stores.
#
# WITHOUT THE WATCHER there is no builder and no snapshot, and `_task_rows`
# builds fresh under `_BUILD_LOCK` as it always did. A snapshot nobody bumps is
# a stale listing, and tests build apps that never start the watcher thread
# (conftest `_no_tasks_watch_thread`) and read a listing right after writing
# to it.


class _Snapshot:
    __slots__ = ("generation", "rows")

    def __init__(self, generation: int, rows: list[dict]):
        self.generation = generation
        self.rows = rows


# One build at a time. `_SCAN`, `_FULL` and the rest of the module's caches are
# plain dicts filled by the build; two builds interleaving would read the same
# transcript twice from byte zero and race each other's offsets.
_BUILD_LOCK = threading.Lock()
# Guards `_snapshot`, `_building`, `_builder_on`; notified on every publish.
_SNAP_COND = threading.Condition()
_snapshot: _Snapshot | None = None
_building = False
_builder_on = False
_builder_thread: threading.Thread | None = None
# How long a request waits for the snapshot to catch up with the generation it
# asked at before serving the one it has. A warm rebuild is tens of
# milliseconds, so this is never felt on a healthy machine; it is the ceiling
# on how long a slow disk can hold a listing request.
SNAPSHOT_CATCHUP_SEC = 2.0
# How long a request on a process whose FIRST build has not finished waits for
# it before building one itself. The warm build reads every transcript on the
# machine and is seconds on a big ~/.claude; a request that gave up early would
# only start a second copy of the same read.
FIRST_BUILD_WAIT_SEC = 60.0
# The builder rebuilds at least this often with no bump at all. The watcher
# names registry rows, live transcripts, cards and marks; a transcript growing
# under a session nobody registered, or a store written by a path that forgot
# to notify, used to be caught by the page's own 20 s full poll, and this is
# that net, server-side.
REBUILD_FLOOR_SEC = 10.0
# A build slower than this is logged with its breakdown. The first bundle that
# showed the pile-up needed a thread dump to name it; one warning line with
# the collect / parked / rows split would have.
SLOW_BUILD_SEC = 2.0


def warm() -> None:
    """Build the first snapshot, so the first real listing is warm — then, with
    the watcher running, start the builder thread that keeps it current.

    The process starts with `_SCAN` and the head cache empty, and the first
    build reads every transcript on the machine from byte zero — close to a
    gigabyte and three seconds on a busy laptop. Called from the app's startup
    event on a thread of its own (server/app.py), never from create_app: tests
    build apps without lifespan and must not read the developer's real
    ~/.claude. This thread ENDS when the first build does (tests join it to
    know the warm listing is in); the builder loop is a thread of its own.
    """
    global _builder_on, _builder_thread
    started = time.monotonic()
    # REQUESTS WAIT FOR THIS BUILD, THEY DO NOT REPEAT IT (D1610). With the
    # watcher running the snapshot path is switched on BEFORE the first build,
    # so a listing that arrives while it runs takes its result
    # (`_rebuild_snapshot` is single-flight). Switched on after, every request
    # that had queued behind the first build then ran a whole build of its
    # own, one after another: the log of a real launch shows the first listing
    # at 38 s and the next six at 2.7 s apiece behind it.
    # Other builds' erases, and a scrub an erase could not finish, applied to
    # this build's search index (`tasks_search.forget`) on a thread of its own:
    # one directory read when there is none, and the listing never waits.
    try:
        tasks_search.redo_pending()
    except Exception:  # noqa: BLE001 - retried by the next search pass
        logger.debug("tasks search: startup scrub failed", exc_info=True)
    serving = False
    if tasks_watch.running():
        with _SNAP_COND:
            serving = not _builder_on
            _builder_on = True
    # THE INDEX FIRST (2026-10-09, tasks_index.py): every transcript whose
    # size and mtime the index still matches arrives in `_SCAN` and the head
    # cache already read, so the build below reopens only what changed since
    # the last run — a launch, not a gigabyte.
    try:
        tasks_index.seed(_SCAN, _BUILD_LOCK)
        try:
            snap = _rebuild_snapshot()
        except Exception:  # noqa: BLE001 — a warm that fails costs nothing but the warmth
            # …and the builder still starts: with none, no snapshot is ever
            # published, and `snapshot_rows` readers (the Monitor's labels)
            # would see None for the life of the process. Its next build
            # publishes one.
            logger.debug("tasks warm failed", exc_info=True)
        else:
            logger.info("tasks warm: %d rows in %.2fs", len(snap.rows),
                        time.monotonic() - started)
            tasks_index.save(_SCAN, _BUILD_LOCK)
        _start_reindex()
    finally:
        # THE SNAPSHOT PATH IS ON, SO SOMETHING MUST FEED IT: whatever the
        # lines above did, the builder starts — and if it cannot, the path is
        # switched back off, so a request builds for itself as it did before
        # there was a builder, rather than waiting on a snapshot nobody will
        # ever publish.
        if serving:
            try:
                builder = threading.Thread(
                    target=_builder_loop, daemon=True, name="fused-tasks-builder")
                builder.start()
                _builder_thread = builder
            except BaseException:
                with _SNAP_COND:
                    _builder_on = False
                    _SNAP_COND.notify_all()
                raise


# The facts `tasks_index._adopt` took from another derivation's index, read
# again under this one — in the background, after the first listing is out.
# The stop event belongs to ONE run: a reset that gave up waiting for a run
# stuck in a long read must not have its flag cleared by the next run's start.
_reindex_stop = threading.Event()
_reindex_thread: threading.Thread | None = None


def _start_reindex() -> None:
    global _reindex_thread, _reindex_stop
    if not tasks_index.provisional():
        return
    if _reindex_thread is not None and _reindex_thread.is_alive():
        return  # a second `warm`: the pass in flight takes what it adopted too
    _reindex_stop = stop = threading.Event()
    thread = threading.Thread(target=_reindex, args=(stop,), daemon=True,
                              name="fused-tasks-reindex")
    try:
        thread.start()
    except RuntimeError:
        # NO THREAD TO READ THEM AGAIN: the adopted facts would stand for the
        # life of the process, never stored and every write behind them
        # (`_adopted`) never made. Dropped instead, so the next build reads
        # each transcript itself — the cold start there was before adoption.
        logger.warning("tasks index: could not start the re-derivation; "
                       "dropping the adopted facts", exc_info=True)
        with _BUILD_LOCK, _SCAN_LOCK, tasks_store._HEAD_LOCK:
            for path in tasks_index.provisional():
                _SCAN.pop(path, None)
                tasks_store._HEAD_CACHE.pop(path, None)
                tasks_index.settle(path)
        return
    _reindex_thread = thread


def _reindex(stop: threading.Event) -> None:
    """Re-derive every transcript whose facts were adopted from an older index
    (D1610) and swap the fresh ones in, newest transcript first — the rows at
    the top of the page are put right first.

    The read is the cold read the first build used to wait for, and it is
    taken OUTSIDE the build lock, into a record of its own (`_rescan`); the
    lock is held only for the swap. A file that grew meanwhile is caught by
    the next `_scan`, which reads on from the fresh record's offset. A
    transcript that cannot be read again KEEPS NOTHING: its adopted record
    and head are dropped before it is settled, so the next build reads it as
    it reads any file it has no record of, and `tasks_index.save` can never
    store another derivation's fact under this stamp. The builder publishes
    what changed on its own floor; the bump at the end makes the last of it
    prompt, and is a whole-listing one only when a fact actually moved — the
    usual pass changes nothing and no window re-reads anything for it. Never
    raises: the adopted facts are a listing, and stay one."""
    started = time.monotonic()
    moved = False

    def newest_first(path: str) -> float:
        try:
            return -os.path.getmtime(path)
        except OSError:
            return 0.0

    def put(path: str, rec: dict | None, head: tuple | None) -> bool:
        """Swap `path`'s fresh facts in (or, with none, drop the adopted ones)
        and settle it. True when what a listing reads changed."""
        with _BUILD_LOCK:
            if stop.is_set():
                return False
            with _SCAN_LOCK, tasks_store._HEAD_LOCK:
                if rec is None or head is None:
                    changed = _SCAN.pop(path, None) is not None
                    tasks_store._HEAD_CACHE.pop(path, None)
                else:
                    fresh_head = (rec["size"], *head)
                    changed = (_SCAN.get(path) != rec
                               or tasks_store._HEAD_CACHE.get(path) != fresh_head)
                    _SCAN[path] = rec
                    tasks_store._HEAD_CACHE[path] = fresh_head
            tasks_index.settle(path)
            return changed

    done = 0
    # Until nothing is provisional: every path leaves the set on its turn,
    # read or not, so each lap is shorter than the last.
    while not stop.is_set():
        paths = tasks_index.provisional()
        if not paths:
            break
        for path in sorted(paths, key=newest_first):
            if stop.is_set():
                return
            try:
                rec = _rescan(path)
                # `strict`: a head that could not be READ must not be banked
                # as a head that read empty (`put` would settle it and `save`
                # store it under this stamp).
                head = (tasks_store._parse_head(path, strict=True)
                        if rec is not None else None)
            except Exception:  # noqa: BLE001 — one transcript, not the pass
                logger.debug("tasks reindex failed for %s", path, exc_info=True)
                rec = head = None
            if put(path, rec, head):
                moved = True
            if rec is not None:
                done += 1
    if stop.is_set():
        return
    logger.info("tasks index: re-derived %d adopted transcripts in %.1fs%s",
                done, time.monotonic() - started,
                "" if moved else ", every fact as adopted")
    if moved:
        tasks_watch.notify_all()
    else:
        tasks_watch.notify()


def _builder_loop() -> None:
    """Rebuild the snapshot on every watcher bump, and on `REBUILD_FLOOR_SEC`
    without one. `tasks_watch.wait` returns the moment the generation passes
    the one the last snapshot was built at, so bumps that landed DURING a build
    wake this loop exactly once more — coalescing is free."""
    last = -1
    with _SNAP_COND:
        if _snapshot is not None:
            last = _snapshot.generation
    while True:
        with _SNAP_COND:
            if not _builder_on:
                return
        gen, _ = tasks_watch.wait(max(last, 0), REBUILD_FLOOR_SEC)
        # Checked AGAIN after the wait: `reset_cache` ends the loop by flipping
        # the flag and bumping the watcher, and a build that ran anyway would
        # publish a snapshot — and write the stores — into whatever state the
        # reset was making way for.
        with _SNAP_COND:
            if not _builder_on:
                return
        try:
            snap = _rebuild_snapshot()
        except Exception:  # noqa: BLE001 — a bad build keeps the last snapshot
            logger.debug("tasks snapshot rebuild failed", exc_info=True)
            last = gen
            continue
        last = snap.generation
        # The transcripts this build re-read go to the index now, so the next
        # launch starts from here. Two rows while a session is live, none
        # otherwise; the builder thread's own time, never a request's.
        tasks_index.save(_SCAN, _BUILD_LOCK)


def _rebuild_snapshot() -> _Snapshot:
    """One full build, published as the snapshot — SINGLE-FLIGHT. A caller that
    arrives while a build is running waits for that build and takes its result
    rather than starting another: N callers, one build, which is the pile-up
    the old lock allowed (N callers, N sequential builds) put right.

    The generation is read BEFORE the build, so a bump that lands mid-build
    reads as newer than the snapshot and the builder goes again. Read after,
    it would be stamped on rows that predate it and a client polling
    `/api/tasks/changes` from that number would never hear about the change."""
    global _snapshot, _building
    with _SNAP_COND:
        if _building:
            before = _snapshot
            while _building:
                _SNAP_COND.wait()
            if _snapshot is not None and _snapshot is not before:
                return _snapshot
            # The build we waited on published nothing (it failed): run our own.
        _building = True
    try:
        gen = tasks_watch.generation()
        with _BUILD_LOCK:
            rows = _build_task_rows()
        snap = _Snapshot(gen, rows)
        with _SNAP_COND:
            _snapshot = snap
        return snap
    finally:
        with _SNAP_COND:
            _building = False
            _SNAP_COND.notify_all()


def snapshot_rows() -> list[dict] | None:
    """The last published snapshot's rows, or None before the first build.
    NEVER builds: for a reader outside the listing (the Monitor's process
    labels, sysmon/labels.py) that may not pay for one, once a second."""
    with _SNAP_COND:
        return _snapshot.rows if _snapshot is not None else None


def _await_snapshot(at_least: int, timeout: float) -> _Snapshot | None:
    """The snapshot once its generation reaches `at_least`, or whatever is held
    when `timeout` runs out. None only when no build has ever finished."""
    deadline = time.monotonic() + max(0.0, timeout)
    with _SNAP_COND:
        while _snapshot is None or _snapshot.generation < at_least:
            remaining = deadline - time.monotonic()
            # ...or the moment the builder is switched off under the wait
            # (`warm` could not start it, `reset_cache`): nothing will publish
            # what this is waiting for, and the caller builds for itself.
            if remaining <= 0 or not _builder_on:
                break
            _SNAP_COND.wait(remaining)
        return _snapshot


def _listing(at_least: int | None = None) -> tuple[list[dict], int]:
    """The full rows and the generation they stand for.

    With the builder running: the snapshot, waited for up to
    `SNAPSHOT_CATCHUP_SEC` to reach `at_least` (the caller's generation, else
    the watcher's current one). The generation returned is the SNAPSHOT'S, not
    the watcher's — a client that long-polls `/api/tasks/changes` from it will
    be told about anything the snapshot had not seen.

    Without it: a fresh build of the caller's OWN, under the build lock — and
    the generation read before that build, never the watcher's after it
    (bugbot, PR #1405: the first requests of a process land here while `warm`
    is in flight, and rows stamped with a generation the watcher has since
    moved past make a client skip those changes). Not shared with a build
    already in flight: that build may have started against state this caller
    has since seen reset (a test's fixture, with the previous test's warm
    thread still reading), and the lock makes the wait cost the same."""
    with _SNAP_COND:
        serving = _builder_on
    if not serving:
        gen = tasks_watch.generation()
        with _BUILD_LOCK:
            return _build_task_rows(), gen
    want = tasks_watch.generation() if at_least is None else at_least
    snap = _await_snapshot(want, SNAPSHOT_CATCHUP_SEC)
    if snap is None:
        snap = _await_snapshot(want, FIRST_BUILD_WAIT_SEC) or _rebuild_snapshot()
    return snap.rows, snap.generation


def launcher_task_rows() -> list[dict]:
    """The listing rows for the launcher and the in-app search's Tasks group
    (`launcher.task_results`): whatever snapshot is held, never waited on —
    a keystroke's answer may be a moment stale, never slow. While the first
    build runs there are none yet; with no builder (tests, a server that
    could not start it) the caller's own build, as `_listing` does."""
    rows = snapshot_rows()
    if rows is not None:
        return rows
    with _SNAP_COND:
        serving = _builder_on
    return [] if serving else _listing(0)[0]


def _narrowed(only: frozenset | set, at_least: int | None = None) -> tuple[list[dict], int]:
    """The rows under the `only` keys, and the generation they stand for.

    With the builder running: the snapshot filtered (`_listing`). The full rows
    are the truth every narrowed answer used to re-derive at full cost — one
    `_collect` and one runs-tree walk per long-poll answer, woken about once a
    second per open document by transcript writes. The generation is read in
    the same call as the rows, so a caller comparing it to the one it wanted
    is judging the rows it holds and not a snapshot published since.

    Without the builder: a narrowed build under the build lock, as it always
    ran — it builds rows for the named keys alone and runs none of the
    full listing's side effects (`current_apps.observe` prunes what it does not
    see, and must never see a partial listing)."""
    with _SNAP_COND:
        serving = _builder_on
    if not serving:
        gen = tasks_watch.generation()  # before the build, as `_listing`
        with _BUILD_LOCK:
            return _build_task_rows(only), gen
    rows, have = _listing(at_least)
    return [row for row in rows if row.get("key") in only], have


def _task_rows(only: frozenset | set | None = None,
               at_least: int | None = None) -> list[dict]:
    """The listing rows — every one (`_listing`), or those under the `only`
    keys (`_narrowed`)."""
    if only is None:
        return _listing(at_least)[0]
    return _narrowed(only, at_least)[0]


#: Whether the full listing build files away a task whose folder is gone
#: (see the pass in `_build_task_rows`). Not a preference — the owner's call
#: (2026-10-22) is that this is simply what the listing does — but a module
#: seam, because nearly every transcript the test suite writes names a cwd
#: that does not exist (`/p`), and `tests/conftest.py` turns it off for the
#: suite; the one test of the pass turns it back on.
ARCHIVE_MISSING_FOLDERS = True


def _folder_missing(project: object, target: object, fresh: bool = False) -> bool:
    """Is the folder this task's conversation lives in gone from the disk?

    The same folder the page's door opens (`useMissingFolders.taskFolder`):
    the project first, the target for a row carrying no project. One `exists`
    per folder per build — the build already asks about every target
    (`_place`, `_task_entry`), so this is the answer it was throwing away.
    `fresh` asks the disk itself, past the pass's memo."""
    folder = str(project or target or "")
    if not folder:
        return False
    try:
        return not (os.path.exists(folder) if fresh else _fs("exists", folder))
    except (OSError, ValueError):
        return False


# ---- which GitHub repository a task's folder is in --------------------------
# The Tasks page's PR view (2026-10-16) groups rows by repository, then by pull
# request, and links each heading to github.com — so every row carries the
# `owner/repo` slug of its folder's `origin` remote. Read off `.git/config`
# directly (no subprocess: a listing build touches hundreds of rows), through a
# worktree's `.git` file and its `commondir`, and cached per folder for a
# minute: remotes do not change between two polls.
_REPO_CACHE: dict = {}
_REPO_CACHE_TTL_S = 60.0
_REPO_CACHE_LOCK = threading.Lock()


def _git_common_dir(folder: str):
    """The common git dir for `folder` (walking up), or None outside a repo."""
    cur = os.path.abspath(folder)
    for _ in range(64):
        dot = os.path.join(cur, ".git")
        try:
            if os.path.isdir(dot):
                gitdir = dot
            elif os.path.isfile(dot):
                with open(dot, encoding="utf-8", errors="replace") as fh:
                    head = fh.read(4096).strip()
                if not head.startswith("gitdir:"):
                    return None
                gitdir = head[len("gitdir:"):].strip()
                if not os.path.isabs(gitdir):
                    gitdir = os.path.normpath(os.path.join(cur, gitdir))
            else:
                parent = os.path.dirname(cur)
                if parent == cur:
                    return None
                cur = parent
                continue
            common = os.path.join(gitdir, "commondir")
            if os.path.isfile(common):
                with open(common, encoding="utf-8", errors="replace") as fh:
                    rel = fh.read(4096).strip()
                if rel:
                    gitdir = rel if os.path.isabs(rel) else os.path.normpath(os.path.join(gitdir, rel))
            return gitdir
        except (OSError, ValueError):
            return None
    return None


_GITHUB_URL = re.compile(
    r"^(?:https?://|ssh://)?(?:[\w.-]+@)?github\.com[:/]+([\w.-]+)/([\w.-]+?)(?:\.git)?/?$",
    re.IGNORECASE,
)


def _github_slug(url: str) -> str:
    """`owner/repo` for a GitHub remote URL of any spelling, else ""."""
    m = _GITHUB_URL.match((url or "").strip())
    return f"{m.group(1)}/{m.group(2)}" if m else ""


def _repo_slug_uncached(folder: str) -> str:
    common = _git_common_dir(folder)
    if not common:
        return ""
    try:
        with open(os.path.join(common, "config"), encoding="utf-8", errors="replace") as fh:
            text = fh.read(65536)
    except (OSError, ValueError):
        return ""
    section = ""
    first_url = ""
    for raw in text.splitlines():
        line = raw.strip()
        if line.startswith("["):
            section = line.lower()
            continue
        if not line.lower().startswith("url"):
            continue
        _, _, value = line.partition("=")
        value = value.strip()
        if section == '[remote "origin"]':
            return _github_slug(value)
        if section.startswith("[remote ") and not first_url:
            first_url = value
    return _github_slug(first_url)


def _repo_slug(folder: object) -> str:
    """The GitHub `owner/repo` the folder's remote points at, "" when there is
    none (not a repo, no remote, not GitHub). Cached per folder for a minute."""
    path = str(folder or "")
    if not path:
        return ""
    now = time.monotonic()
    with _REPO_CACHE_LOCK:
        hit = _REPO_CACHE.get(path)
        if hit and now - hit[0] < _REPO_CACHE_TTL_S:
            return hit[1]
    slug = _repo_slug_uncached(path)
    with _REPO_CACHE_LOCK:
        if len(_REPO_CACHE) > 4096:
            _REPO_CACHE.clear()
        _REPO_CACHE[path] = (now, slug)
    return slug


def _row_prs(sid: str, rec: dict | None, settings: dict | None,
             persist: bool = True) -> list[dict]:
    """The stored PRs plus any the scan has seen that the store has not, the
    new ones persisted (a shrunk transcript restarts the scan, so the scan alone
    forgets) — unless `persist` is off (`_adopted`: the store merges and never
    forgets, so a PR only an older derivation saw would stay). Oldest first;
    `[]` for none."""
    stored = tasks_store.session_prs(settings or {}, sid)
    seen = {f"{p['repo'].lower()}#{p['number']}" for p in stored}
    merged = stored + [p for p in (rec.get("prs") or [] if rec else [])
                       if f"{p['repo'].lower()}#{p['number']}" not in seen]
    if merged != stored and sid and persist:
        try:
            tasks_store.record_prs(sid, merged)
        except (OSError, ValueError):
            pass  # costs the filing, not the row
    return merged


_BRANCH_CACHE: dict[str, tuple[int, str]] = {}   # HEAD path -> (mtime_ns, branch)
_GITDIR_CACHE: dict[str, tuple[int, str]] = {}   # `.git` file -> (mtime_ns, git dir)
_BRANCH_MISS: dict[str, float] = {}              # worktree path -> when it was not there
_BRANCH_MISS_SEC = 30.0


def _worktree_branch(path: str) -> str:
    """The branch checked out in a LINKED worktree, read off its HEAD file (no
    `git` process): "" when the folder is gone, is not a linked worktree, or
    HEAD is detached.

    Only a linked worktree counts: its `.git` is a FILE naming its git dir. A
    `.git` DIRECTORY is a main checkout, and its branch (usually `main`) says
    nothing about this task — every row would read "main". The `.git` file's
    resolution is cached on its mtime, the branch on HEAD's mtime, and a path
    that is not there is not stat'ed again for `_BRANCH_MISS_SEC`."""
    now = time.monotonic()
    missed = _BRANCH_MISS.get(path)
    if missed is not None and now - missed < _BRANCH_MISS_SEC:
        return ""
    dot_git = os.path.join(path, ".git")
    try:
        st = os.stat(dot_git)
        if not os.path.isfile(dot_git):
            return ""
        hit = _GITDIR_CACHE.get(dot_git)
        if hit is not None and hit[0] == st.st_mtime_ns:
            git_dir = hit[1]
        else:
            with open(dot_git, encoding="utf-8", errors="replace") as fh:
                line = fh.read(4096).strip()
            if not line.startswith("gitdir:"):
                return ""
            git_dir = line[len("gitdir:"):].strip()
            if not os.path.isabs(git_dir):
                git_dir = os.path.normpath(os.path.join(path, git_dir))
            if len(_GITDIR_CACHE) > 4000:
                _GITDIR_CACHE.clear()
            _GITDIR_CACHE[dot_git] = (st.st_mtime_ns, git_dir)
        head = os.path.join(git_dir, "HEAD")
        mtime = os.stat(head).st_mtime_ns
        cached = _BRANCH_CACHE.get(head)
        if cached is not None and cached[0] == mtime:
            return cached[1]
        with open(head, encoding="utf-8", errors="replace") as fh:
            ref = fh.read(4096).strip()
    except OSError:
        if len(_BRANCH_MISS) > 4000:
            _BRANCH_MISS.clear()
        _BRANCH_MISS[path] = now
        return ""
    _BRANCH_MISS.pop(path, None)
    branch = ref[len("ref: refs/heads/"):] if ref.startswith("ref: refs/heads/") else ""
    if len(_BRANCH_CACHE) > 4000:
        _BRANCH_CACHE.clear()
    _BRANCH_CACHE[head] = (mtime, branch)
    return branch


def _row_branches(rec: dict | None, prs: list[dict]) -> list[str]:
    """The branches a row names, deduped in order: the worktrees the session
    made (their checked-out branch), then its PRs' head branches as far as
    `pr_status` has heard them — the Detailed view's `pickBranch` order. `[]`
    for none, which is nearly every row."""
    out: list[str] = []
    for path in (rec or {}).get("worktrees") or []:
        branch = _worktree_branch(str(path))
        if branch and branch not in out:
            out.append(branch)
    refs = [f"{p.get('repo')}#{p.get('number')}" for p in prs if p.get("repo")]
    if refs:
        heads = pr_status.head_refs(refs)
        for ref in refs:
            branch = heads.get(ref)
            if branch and branch not in out:
                out.append(branch)
    return out


def _row_hash(row: dict) -> str:
    """A short digest of a row's content, for the page's "is this the row I
    already hold" test. Field order is the build's own and stable, so the plain
    dump is enough; `default=str` because a row may carry a datetime-shaped
    value the encoder would otherwise refuse."""
    try:
        raw = json.dumps(row, separators=(",", ":"), default=str, ensure_ascii=False)
    except (TypeError, ValueError):
        return ""
    return hashlib.blake2b(raw.encode("utf-8"), digest_size=8).hexdigest()


def _build_task_rows(only: frozenset | set | None = None) -> list[dict]:
    """Build the authoritative task rows shared by the two listing shapes.

    Keeping collection here makes the compact sidebar endpoint a projection of
    exactly the same status, unread and activity decisions as the Tasks page.
    FastAPI serializes only the projection returned by that endpoint, so the
    large titles, descriptions and message bodies never cross the wire there.

    `only` narrows the answer to those task keys — the changes endpoint's
    shape. Collection still runs over everything (it is a glob and a store
    read, and a task's key can depend on entries filed under another), but rows
    are built for the named keys alone, and the day-one read initialisation is
    left to the full listing, which is the only caller that knows every count.
    """
    # ONE VIEW OF THE DISK for the whole build (`_disk_memo`, D1610).
    with _disk_memo():
        return _build_rows(only)


def _build_rows(only: frozenset | set | None = None) -> list[dict]:
    t0 = time.monotonic()
    # A browser profile folder renamed or moved in Finder is found again by
    # its id and its chats carried along FIRST (D1741), before this build
    # could call their folder missing and file them away. Throttled.
    if browser_profiles.enabled():
        browser_profiles.reconcile()
    triage = sessions._load_state("triage.json")
    read = tasks_store.read_state()
    now = time.time()
    tasks = _collect()
    t_collect = time.monotonic() - t0
    # ONE READ OF THE FLAG for the whole listing, handed to every row: it is a
    # small JSON read (`prefs.project_queue_enabled`) and asking it per row would
    # pay for it once per task on the machine.
    queue_on = project_queue.enabled()
    # THE LINE IS DERIVED OVER EVERYTHING, BEFORE THE NARROWING. Where a task
    # stands is a fact about every other task waiting on the same folder, so a
    # changes answer that asked about one row would otherwise report it at #1
    # with three tasks in front of it. `only` narrows what is BUILT, never what
    # the queue is read from — the same reason collection itself still runs over
    # the whole store.
    # ONE READ OF THE SCHEDULER'S STORE for the whole listing: the line's index
    # (`order_key` walks it to keep a follower behind its leader) and the busy
    # pass below both want the same entries, and reading them twice would be two
    # answers about one file a write could land between.
    entries = schedule.list_entries()
    queue = _queue_lines(tasks, now, _by_entry_id(entries))
    listed = tasks
    if only is not None:
        listed = {key: task for key, task in tasks.items() if key in only}
    # One pass over the store for every row: which conversations the scheduler
    # is still waiting on. See `_status`.
    busy = schedule.busy_sessions(entries)
    # One scan of the runs tree for every row: which conversations are parked on
    # a card nobody has answered. See `_parked_runs`. SKIPPED when the watcher
    # knows nothing is alive — the same gate `tasks_watch.tick` puts before its
    # own walk of the tree, for the same reason: a card is raised by a live
    # run, and a live run is registered or inside its send mark. The runs tree
    # is never pruned, so the walk is 120 directories and a `json.load` each to
    # learn, in the ordinary case, that nobody is parked. Without the watcher
    # (tests) the walk is always taken.
    # The same walk answers which conversations a live session host is still
    # holding BACKGROUND WORK for (`_hosted_runs`) — and the same gate holds:
    # a host keeps its `claude` alive, and a live `claude` is registered.
    # Handed to the watcher too, so the row hears when that work ends without
    # the CLI waking (`tasks_watch._read_background_runs`).
    t1 = time.monotonic()
    if tasks_watch.running() and not tasks_watch.anything_live():
        parked, pending = {}, {}
    else:
        parked, pending = _hosted_runs()
    by_run: dict = {}
    for session_id, (run_dir, size, _jobs) in pending.items():
        by_run.setdefault(run_dir, (size, set()))[1].add(session_id)
    tasks_watch.watch_background(by_run)
    t_parked = time.monotonic() - t1
    # ONE read of the drafts store for the whole build, for the same reason
    # `read` and `busy` are read once: it is one small file, the join below
    # asks it per session, and `_draft_rows` asks it again.
    task_drafts, chat_drafts = drafts.list_all()
    # A STRANDED DRAFT NUMBER IS SETTLED HERE (`new:<file>` or `draft:<id>`,
    # whichever key the send tagged its run with), before a number is
    # allocated below: a key with no record left behind it hands its number to
    # the session the send created (`_settle_new_chats` — and see its docstring
    # for why this is the server's job, and why a key that still HAS a record
    # is never touched). A settle rewrites the store this build has already
    # read, so the read is taken again; it is one small file, and it only
    # happens on the build a number is settled in.
    if _settle_new_chats(chat_drafts, task_drafts):
        task_drafts, chat_drafts = drafts.list_all()
    # …and the same read, asked the session's way round: which conversation has
    # a New task form being written into it. Off the STORE and not off the rows
    # this build produces, so a `/api/tasks/changes` poll narrowed to the
    # session alone — which builds no draft rows at all — still answers a row
    # that knows about its draft (`_bound_chips`).
    bound_chips = _bound_chips(task_drafts)
    # Every listing row carries `last_message` (see `_row`'s doc comment).
    last_message = True
    # ONE READ of the per-session model/effort record for the whole listing,
    # same reason as every join above: it is one small file, and asking it per
    # row would open it once per task on the machine.
    settings = tasks_store.settings_state()
    for task in listed.values():
        _place(task)
    numbers = _numbers(listed)
    icons = _icon_faces()
    # The number and the name of whoever is in front, once the listing's own
    # allocation has run: a task seeing its first listing gets its number HERE,
    # and a holder outside a narrowed answer is named from the stored table.
    # See `_name_ahead`.
    _name_ahead(queue, numbers, tasks)
    rows = []
    # Sessions whose archive record the thread has outlived — see `_revived`.
    # Collected across the loop and written once, after it, so the listing is
    # not doing IO in the middle of building rows.
    revived: list[str] = []
    # Sessions wanting a stable AI title (`_title_candidate`), or None with
    # `task_summary_titles_enabled` off. Read once per listing, not per row.
    summary_titles = shell_prefs.task_summary_titles_enabled()
    recap_wants = [] if summary_titles else None
    if recap_wants is None:
        _recap_drop_queue()
    t2 = time.monotonic()
    for task in listed.values():
        try:
            row = _row(task, numbers.get(task["key"], ""), triage, read, now,
                       busy, revived, parked, queue, queue_on,
                       chat_drafts, bound_chips, settings, last_message,
                       recap_wants, pending, summary_titles, icons)
        except (OSError, ValueError, KeyError, TypeError):
            continue  # one unreadable task, not an unreadable page
        rows.append(row)
    # WHICH BLOCKED ROWS THE BACKGROUND JOB WILL RETRY (D1717): the page says
    # "Retries automatically" only on these. One read of the switch.
    # False for a standing reason too (the switch, an agent switched off, a
    # streak past seven days): the words are never a promise the job breaks.
    retry_ctx = (retry_context(entries)
                 if shell_prefs.auto_retry_blocked_enabled() else None)
    # By the same rule the job's road takes (a limit past its reset that
    # reads done included).
    for row in rows:
        row["auto_retry"] = (retry_ctx is not None
                             and bool(auto_retry_road(row, now, retry_ctx)[0]))
    t_rows = time.monotonic() - t2
    if recap_wants is not None:
        _recap_feed(recap_wants,
                    any(r.get("status") == "in_progress" for r in rows),
                    full=only is None)
    total = time.monotonic() - t0
    if total >= SLOW_BUILD_SEC:
        # The breakdown names the slow half without a thread dump: `collect`
        # is the transcript glob and the stores, `parked` the runs-tree walk,
        # `rows` the per-transcript incremental read.
        logger.warning(
            "slow tasks build: %.1fs for %d rows (collect %.1fs, parked %.1fs, "
            "rows %.1fs)%s", total, len(rows), t_collect, t_parked, t_rows,
            "" if only is None else " [narrowed]")
    # COMEBACKS THE CONVERSATION OUTLIVED, called off (`_stale_comebacks`).
    # After the loop for the same reason `revived` is: the rows are built,
    # and a cancel that fails costs one poll, never the listing.
    retired: set[str] = set()
    for task in listed.values():
        if _adopted(task):
            continue  # `served_at` is not this derivation's yet
        for entry_id in _stale_comebacks(task):
            try:
                if schedule.cancel(entry_id) is not None:
                    retired.add(task["key"])
            except OSError:
                pass
    if retired:
        tasks_watch.notify(retired)
    for session_id in revived:
        # THE WAY OUT OF ARCHIVE IS ACTIVITY, and it has to be a real way out:
        # the row already reads as its derived lane above, and leaving the
        # record on disk would put the task back in Archive the moment it went
        # quiet again. Best-effort — a filing we could not drop costs one poll's
        # worth of the row coming back, never the listing. A `pending:` key is
        # a session-less task's KEY filing (`_row`), dropped from its own store.
        try:
            if session_id.startswith(tasks_store.PENDING_PREFIX):
                tasks_store.clear_archived(session_id)
            else:
                sessions.clear_triage(session_id)
        except OSError:
            pass
    # Day one: everything that already exists is read. Done HERE, from the
    # counts the rows just produced, because this is the only place that knows
    # them — and done after the rows are built rather than before, so it costs
    # one extra pass on exactly one request in the store's lifetime.
    if only is None and not tasks_store.initialized(read):
        tasks_store.initialize([(r["key"], r["message_count"]) for r in rows])
    # DRAFTS ARE ROWS TOO — the New task modal's half-filled forms AND the
    # chats that have been typed into but never sent (`new:<file>`) — added
    # here, AFTER the day-one read baseline and BEFORE the sort. After, because
    # a draft has no messages and nothing to have read; before, because the
    # Board orders Upcoming off this list and a draft has to arrive already in
    # its place rather than appended past the end of the lane.
    rows.extend(_draft_rows(only, chat_drafts, task_drafts))
    rows.sort(key=_row_order)
    # TWO FACTS EVERY ROW CARRIES SO NO WINDOW HAS TO ASK AGAIN (2026-10-09,
    # Tasks latency design D4/D7). `folder_missing`: the page used to stat
    # every distinct folder itself (`useMissingFolders`, 516 `/api/fs/stat`
    # per window on this machine) to learn what `_task_entry` had already
    # looked at. `row_hash`: the 20 s floor read keeps a row object the page
    # already holds when the server's row reads the same; comparing two short
    # hashes replaces stringifying both sides of every row in every window.
    # Stamped here, after the sort and the drafts, so a draft row and a
    # narrowed build carry them too. The hash is of the row WITHOUT itself.
    # A TASK WHOSE FOLDER IS GONE IS FILED AWAY (owner, 2026-10-22: the
    # default, not a switch). Decided off the same `folder_missing` stamp the
    # row is about to carry, by the same gesture the Archive button makes
    # (`archive_task`: pending runs into the gone folder called off, the
    # session filed), on the FULL listing only — a narrowed changes answer
    # stats a few rows and should not be the one filing things. A row that is
    # in flight (running, parked on a card, standing in the queue) is left to
    # settle and is caught on a later poll: `archive_task` would stop its run
    # from inside the builder, and a parked stop can wait. A draft has no
    # session to file. The filing sticks while the folder is gone — Unarchive
    # or a reviving message lasts one poll — and "gone" is `exists`, so a
    # folder on an unmounted volume is filed until the volume is back.
    # ONLY A TASK WITH A SESSION (CodeRabbit, PR #1863): a pending-only task
    # — a scheduled message whose run has not happened yet — has nothing to
    # file, so `archive_task` would cancel its entry and file nothing, and the
    # next build would drop the task altogether (`_is_task`): work called off
    # with no archived row to take it back from. It keeps its row, wearing the
    # "Folder no longer exists" door, for the person to decide.
    # NOR A ROW THAT IS LIVE OR HOLDING BACKGROUND WORK (CodeRabbit, PR
    # #1863): a marked-live session with no parsed messages yet reads `done`
    # (`_status` only asks liveness once there are messages), and
    # `background_jobs` is a badge beside the status by design — both would
    # pass the status guard above with a host still running.
    # THE FILING LANDS FIRST, the cancellations after (CodeRabbit, PR #1863):
    # `archive_task` cancels the pending entries and then writes the triage,
    # and a triage write that failed would leave the entries cancelled with
    # nothing filed to take them back from. Writing the record first and only
    # then calling `archive_task` (whose own write is the same record again)
    # means a failure costs nothing but this poll's attempt.
    # Best-effort like `revived` above: one filing that fails costs the row
    # coming back next poll, never the page.
    auto_file = only is None and ARCHIVE_MISSING_FOLDERS
    auto_filed: set[str] = set()
    for row in rows:
        row["folder_missing"] = _folder_missing(row.get("project"), row.get("target"))
        if (auto_file and row["folder_missing"] and row.get("kind") != "draft"
                and row.get("status") not in ("in_progress", "needs_attention",
                                              "queued", _FILED)
                and not row.get("live") and not row.get("background_jobs")
                and row.get("key") in listed
                and listed[row["key"]].get("session_id")
                and not _adopted(listed[row["key"]])):
            # GONE IS ASKED OF THE DISK AGAIN BEFORE ANYTHING IS FILED ON IT
            # (D1610). The pass's answer was taken when the task was placed —
            # a whole build ago, which on a cold build is tens of seconds —
            # and the filing cancels the task's pending runs. A folder that
            # is back by now is not missing. Asked only here, of the rare row
            # about to be filed: the rows already in Archive for a gone
            # folder (hundreds, on an old machine) keep the pass's answer.
            if not _folder_missing(row.get("project"), row.get("target"), fresh=True):
                row["folder_missing"] = False
                filed = False
            else:
                try:
                    sessions.write_triage(listed[row["key"]]["session_id"], _FILED)
                    _, filed, _ = archive_task(listed[row["key"]], parked,
                                               teardown=False)
                except (OSError, ValueError, KeyError, TypeError):
                    filed = False
            if filed:
                # Patched in place so THIS build already reads archived — the
                # hash below is of the row as filed, and `observe` does not
                # put the gone folder's app back on the desk off a row that
                # is about to vanish.
                row["status"] = _FILED
                # Filed is never retried: the flag follows (CodeRabbit #3065).
                row["auto_retry"] = False
                auto_filed.add(row["key"])
        # `repo`: the PR view's "which repository" (and its link), read once
        # here rather than by every window.
        row["repo"] = ("" if _in_browser_profiles(row)
                       else _repo_slug(row.get("project") or row.get("target")))
        row["row_hash"] = _row_hash(row)
    if auto_filed:
        tasks_watch.notify(auto_filed)
    # The Current apps desk (current_apps.py) learns about NEW tasks here —
    # the one place every task on the machine passes, whatever started it.
    # Best-effort: the desk is a side table, and a store that cannot be
    # written costs an app on the sidebar, never the listing.
    # Not from a partial listing: `observe` reads its argument as EVERY live
    # task and prunes what it does not see (bugbot, PR #892).
    if only is None:
        try:
            # WITHOUT THE DRAFTS. `observe` reads a row as a task that exists
            # and puts its folder on the desk; a half-typed form is not a task
            # under an app yet, and a draft that was discarded would leave an
            # app behind that nothing ever ran in.
            current_apps.observe([r for r in rows if r.get("kind") != "draft"])
        except OSError:
            pass
    # ONE TASK, ONE ROW — and it is the CONVERSATION's row (Akshil,
    # 2026-09-12).
    #
    # A task draft bound to a session is not a second thing beside that
    # conversation, it is the conversation's next message being written. Round 3
    # said so by emitting a DRAFT row wearing the session's number and dropping
    # the session's own row behind it, and every part of that was wrong to read:
    # the reader lost the title and the lane they knew, the Cards wall lost the
    # card entirely (it draws transcripts, and `kind:"draft"` has none), and a
    # click on the row opened a modal where every other session row opens the
    # chat.
    #
    # So there is nothing to do here at all. The bound draft is simply not a row
    # (`_draft_rows`) and not a number (`_draft_numbers`); the session's row is
    # untouched but for the chip it now wears (`_bound_chips`, joined in `_row`),
    # and NOTHING IS HIDDEN — no status to check, no pulse to protect, no claim
    # to read off a store because no row is being dropped. This tail used to
    # hold that swap, and the absence is the fix (bugbot, PR #1126).
    return rows


def _page_scope(x_fused_page: str | None) -> tuple[str, str, str]:
    """`(page, app_dir, entry_html)` for the page named by `X-Fused-Page`, or
    three "" when the header is missing or not an absolute path.

    The page-side `fused.tasks` API's one idea of "this app": the app folder the
    calling page belongs to (`current_apps.app_dir_for` — the registry first,
    then the nearest ancestor with a declared entry page), else the page's own
    folder. `entry_html` is that folder's declared entry page, else the page
    itself — the default target of a task a page creates, for the same reason
    `_create_app_task` targets the file: "open this task" lands on the page."""
    page = unquote(x_fused_page) if x_fused_page else ""
    if not page or not os.path.isabs(page):
        return "", "", ""
    page = os.path.abspath(page)
    folder = os.path.dirname(page)
    app_dir = current_apps.app_dir_for(folder) or folder
    entry = ""
    try:
        entry = app_listing.app_entry(app_dir) or ""
    except OSError:
        entry = ""
    return page, app_dir, entry or page


def _scope_dir(under: str, scope: str, x_fused_page: str | None):
    """`(dir, None)` for a listing's `?under=` / `?scope=app`, `("", None)` for
    no scope at all (the unfiltered listing, unchanged), or `("", error)`."""
    if scope and scope != "app":
        return "", _error(f"scope: expected 'app', got {scope!r}", status=400)
    if scope == "app":
        _page, app_dir, _entry = _page_scope(x_fused_page)
        if not app_dir:
            return "", _error("scope=app needs an X-Fused-Page header naming "
                              "an absolute page path", status=400)
        return app_dir, None
    under = (under or "").strip()
    if not under:
        return "", None
    if not os.path.isabs(os.path.expanduser(under)):
        return "", _error("under: expected an absolute directory", status=400)
    return os.path.abspath(os.path.expanduser(under)), None


def _path_within(path: str, root_real: str) -> bool:
    """Is `path` `root_real` or under it — by path components, never by string
    prefix (`/A/app-old` is not under `/A/app`). `root_real` is realpath'd."""
    if not path:
        return False
    expanded = os.path.expanduser(path)
    try:
        real = os.path.realpath(expanded)
        return os.path.commonpath([real, root_real]) == root_real
    except ValueError:  # a relative mix
        return False


def _scoped(rows: list[dict], scope_dir: str) -> list[dict]:
    """The rows whose `target` (else `project`) is `scope_dir` or under it."""
    if not scope_dir:
        return rows
    root_real = os.path.realpath(scope_dir)
    return [row for row in rows
            if _path_within(str(row.get("target") or ""), root_real)
            or _path_within(str(row.get("project") or ""), root_real)]


@router.get("/api/tasks")
def api_tasks(under: str = Query(""), scope: str = Query(""), bot: str = Query(""),
              x_fused_page: str | None = Header(default=None),
              accept_encoding: str = Header(default="")):
    """Every task, newest activity first, each with its three newest messages.

    Includes tasks that have never been scheduled (a chat session is a task) and
    tasks that have never run (a message scheduled for tomorrow is a task, §5).
    Excludes the ones that stopped being tasks: no session, and nothing left to
    run — see `_is_task`. That is an absence of a task, not a filter hiding one.

    `?under=<abs dir>` or `?scope=app` (the app of the `X-Fused-Page` caller)
    keeps only tasks whose target or project is that folder or inside it — the
    page-side `fused.tasks.list`. `?bot=<id>` keeps only the tasks that bot
    started (the row's `bot`), on top of either. No param is the whole
    listing, unchanged.
    """
    scope_dir, refusal = _scope_dir(under, scope, x_fused_page)
    if refusal is not None:
        return refusal
    bot = (bot or "").strip()
    # The generation is the one the rows STAND FOR (the snapshot's, with the
    # builder running), never the watcher's current one: a client long-polling
    # `/api/tasks/changes` from it must be told about everything these rows
    # have not seen.
    rows, gen = _listing()
    if not scope_dir and not bot:
        return _listing_response(rows, gen, accept_encoding)
    rows = _scoped(rows, scope_dir)
    if bot:
        rows = [row for row in rows if row.get("bot") == bot]
    return {"tasks": rows, "generation": gen}


# THE WHOLE LISTING, SERIALISED AND GZIPPED ONCE PER SNAPSHOT (2026-10-09,
# Tasks latency design, Phase A). 821 rows are 1.7 MB of JSON and every open
# window asks for them every 20 s; the server encoded them per request and the
# wire carried them uncompressed. One encode per generation, served to every
# window, ~0.3 MB on the wire. KEYED ON THE ROWS OBJECT, not the generation:
# the builder rebuilds every `REBUILD_FLOOR_SEC` with the generation standing
# still, and those rebuilds are what refresh the time-dependent fields (`live`
# off a transcript's age, `next_run`, queue positions) — a cache that compared
# generations served the previous floor's rows until the next watcher bump.
# A snapshot's rows list is one object for its lifetime, so identity is the
# right key and costs nothing. A scoped listing (`?under`/`?scope`) is per
# caller and takes the ordinary path.
_GZ_LOCK = threading.Lock()
_GZ_CACHE: dict[str, tuple[list, bytes, bytes]] = {}


def _listing_response(rows: list[dict], gen: int, accept_encoding: str) -> Response:
    with _GZ_LOCK:
        hit = _GZ_CACHE.get("all")
        if hit is None or hit[0] is not rows:
            raw = json.dumps({"tasks": rows, "generation": gen},
                             separators=(",", ":"), default=str,
                             ensure_ascii=False).encode("utf-8")
            hit = (rows, raw, gzip.compress(raw, compresslevel=3))
            _GZ_CACHE["all"] = hit
    _, raw, packed = hit
    headers = {"Vary": "Accept-Encoding", "Cache-Control": "no-store"}
    if "gzip" in (accept_encoding or "").lower():
        headers["Content-Encoding"] = "gzip"
        return Response(packed, media_type="application/json", headers=headers)
    return Response(raw, media_type="application/json", headers=headers)


def _draft_changes(keys) -> dict:
    """What the DRAFTS under these keys are at now: `{changed: [{key, version}],
    gone: [key]}`.

    THE PUSH HALF OF VERSIONED WRITES (design-drafts-one-record.md, §3). A
    composer and a New task modal open on one key in two windows have to hear
    about each other, and the rows this endpoint already sends cannot say it: a
    row carries a preview, not the record, and a draft edited in another tab
    changes nothing about the row's shape. So the keys the watcher announced are
    looked up in the drafts store and reported as a version apiece — enough for
    a client to know whether what it holds is stale without asking for it.

    ONE READ AND NO ROW BUILDING. `list_all` is a single json read, which is
    what makes this cheap enough to ride on every long-poll answer;
    `_task_rows` is not asked anything, and no number is allocated.

    `gone` IS NOISY BY CONSTRUCTION and is documented as such for the client
    (drafts-api-contract.md): these keys are announced for every reason a row
    moves, so most of them never had a draft and "there is no draft under this
    key" is simply true of them. What a client may do with it is bounded by
    that — clear an editor it has already adopted a server version for, and
    never discard words it has not saved yet (the same care #1171's cheap `gone`
    for rows is read with)."""
    task_drafts, chat_drafts = drafts.list_all()
    changed: list[dict] = []
    gone: list[str] = []
    for key in sorted(keys):
        ident = drafts.task_draft_id(key)
        record = task_drafts.get(ident) if ident else chat_drafts.get(key)
        if record is None:
            gone.append(key)
        else:
            changed.append({"key": key, "version": int(record.get("version") or 0)})
    return {"changed": changed, "gone": gone}


@router.get("/api/tasks/changes")
async def api_tasks_changes(since: int = Query(-1), wait: float = Query(tasks_watch.MAX_WAIT_SEC),
                      under: str = Query(""), scope: str = Query(""),
                      x_fused_page: str | None = Header(default=None)):
    """What moved since generation `since` — the Tasks page's fast lane.

    Long-poll: answers the moment the watcher (tasks_watch) sees a session
    start, resume, take a prompt or grow its transcript, and otherwise after
    `wait` seconds with nothing. The answer is the full rows for exactly the
    tasks that changed (`rows`), plus the keys that changed but are no longer
    listed (`gone` — archived-into-silence, deleted, or a pending message
    whose session id it has just been rekeyed under). A client further behind
    than the watcher remembers gets `full: true` and reloads the listing.

    The 20-second full listing stays the truth; this only makes the page hear
    about a change without waiting for it.

    `?under=` / `?scope=app` scope `rows` exactly as they scope the listing.
    `gone` is left whole: it is noisy by construction (a key the client never
    held is dropped client-side), and a gone key has no row left to read a
    target off, so there is nothing to filter it by."""
    # ASYNC, AND NOT FOR SPEED (2026-10-08). As a sync route every long-poll
    # held one of anyio's 40 worker threads for its whole 25 s, and every shell
    # document — every embed pane too — keeps one open. The wait is now a
    # future (`tasks_watch.wait_async`); only the answer-building tail, which
    # blocks on the snapshot's own Condition, goes to the threadpool, and only
    # once there is something to answer. `_scope_dir` reads disk for
    # `scope=app` (`_page_scope`), so it rides the threadpool too.
    scope_dir, refusal = await run_in_threadpool(_scope_dir, under, scope, x_fused_page)
    if refusal is not None:
        return refusal
    return await _changes(since, wait, scope_dir)


async def _changes(since: int, wait: float, scope_dir: str) -> dict:
    """The answer to one `/api/tasks/changes` question, already scoped — the
    GET above and the WebSocket feed below both end here."""
    gen, keys = await tasks_watch.wait_async(since, wait)
    if keys is None:
        # `full` too (Bugbot/CodeRabbit, PR #2780): a restart, a `notify_all` or a
        # ring gap is exactly when a dismissal can be folded into the window the
        # client is told to reload, and the listing it reloads carries no map.
        answer = {"generation": gen, "full": True}
    elif not keys:
        answer = {"generation": gen, "rows": [], "gone": [],
                  "drafts": {"changed": [], "gone": []}}
    else:
        answer = await run_in_threadpool(_changes_answer, since, gen, keys,
                                         scope_dir)
    # THE SEEN MAP RIDES EVERY ANSWER (sync test, 2026-12-08). It used to reach
    # a window only on `/api/tasks/pulse`, and a window whose listing feed is
    # running never polls the pulse again (`fedElsewhere`), so a dot dismissed
    # in one window stayed green in every other until a reload. One small json
    # read, off the event loop like the rest of the answer. Unscoped feeds
    # only: a scoped one (`?under=`/`?scope=app`, a page's `fused.tasks.watch`)
    # never adopts it, so it is not worth a read per answer there.
    if not scope_dir:
        answer["seen"] = await run_in_threadpool(tasks_store.seen_done)
    return answer


def _changes_answer(since: int, gen: int, keys, scope_dir: str) -> dict:
    """The rows behind a non-empty change window. Sync, and run off the event
    loop: `_narrowed` blocks on the snapshot builder's Condition until it has
    caught up with `gen`, and `_entries_for` / `_draft_changes` read disk."""
    # Translate before diffing: a rung `pending:<id>` whose entry the listing
    # now files under its run's session is not a task that went away, it is a
    # row that changed its name (`_rekeyed_pendings`, 2026-09-16).
    rekeyed = _rekeyed_pendings(keys)
    # Off the snapshot, once it has caught up with `gen` (`_task_rows`). If it
    # cannot within the catch-up bound — a build stuck on a slow disk — the
    # rows held would predate the change this answer is about, and stamping
    # them `gen` would make the client skip it for good.
    wanted = set(keys) | set(rekeyed.values())
    rows, have = _narrowed(wanted, at_least=gen)
    lagging = have < gen
    if lagging:
        # …BUT A SNAPSHOT PAST THE CLIENT IS NEWS, even one behind the watcher
        # (Akshil, 2026-12-04: a task continued after the usage limit kept its
        # red ring and "Retry now" on the Tasks tab for most of a minute while
        # it ran). With a few sessions writing, the watcher bumps about once a
        # second and a full build on a big machine takes 3–45 s, so the
        # snapshot is ALWAYS a build behind the newest generation: "nothing
        # yet" every time, the fast lane never delivered a row, and every
        # status change waited for the page's 20 s floor read. So answer the
        # window the snapshot CAN speak for — the keys that moved up to its
        # own generation, stamped with it — and the client asks again from
        # there for the rest. Only a snapshot no newer than the client (or a
        # window the ring cannot name) is still "nothing yet".
        part = tasks_watch.keys_between(since, have) if have > since else None
        if part is None:
            return {"generation": since, "rows": [], "gone": [],
                    "drafts": {"changed": [], "gone": []}}
        # The SAME translation the rows were narrowed with, cut to the
        # window — never a second `_rekeyed_pendings`: a session stamped on a
        # pending entry since the first one would name a row the narrowed
        # list does not hold, and the pending key would go out `gone` with
        # nothing to replace it (Bugbot, PR #2679).
        gen, keys = have, part
        rekeyed = {key: to for key, to in rekeyed.items() if key in keys}
        wanted = set(keys) | set(rekeyed.values())
        rows = [row for row in rows if row.get("key") in wanted]
    listed = {row["key"] for row in rows}
    # A rung key whose translation IS listed still answers `gone` — and that is
    # a SWAP, not the deletion this endpoint used to do: the row it re-keys to
    # rides in the same payload, and the client folds the two together in one
    # pass (`mergeTaskChanges`: drop the gone keys, upsert the rows), so the
    # pending row leaves exactly as the session row arrives. What was broken
    # was the naked `gone` with no row behind it.
    gone = {key for key in keys if key not in listed}
    # A rung pending key whose re-keyed row this snapshot does not hold yet
    # is not gone — it is a swap a later answer completes (Bugbot, PR #2679).
    # Lagging answers only: a caught-up snapshot keeps the old rule exactly.
    if lagging:
        gone -= {key for key, to in rekeyed.items() if to not in listed}
    # A pending message that has just RUN is now filed under its session id
    # (§5): the watcher names the session, the session is listed, and the
    # `pending:<entry>` row the client still shows is nobody's key. Name it
    # gone, or two rows stand for one task until the full poll (bugbot #892).
    #
    # SCOPED, and this is the fast lane's whole cost profile. This used to be a
    # second full `_collect()` — a glob over every project dir on the machine and
    # a re-read of the deleted store — paid on every long-poll answer, to look up
    # the entries of the handful of keys the answer already names. `_entries_for`
    # is `_collect`'s entry pass alone, over the scheduler's store, for exactly
    # those keys: the same grouping rule (`_entry_session`, else the pending
    # key), so the `gone` set is identical, without the transcript walk. The
    # keys it is asked about have already survived collection — they were listed
    # a few lines above — so nothing `_collect` would have dropped can enter here.
    entries = _entries_for(listed)
    for key in listed:
        for entry in entries.get(key, ()):
            pending = tasks_store.pending_key(str(entry.get("id") or ""))
            if pending != key:
                gone.add(pending)
    # `drafts` rides alongside the rows: the same keys the watcher announced,
    # answered out of the drafts store with a version apiece, so a composer or a
    # New task card open on one of them learns that another window has written
    # it (`_draft_changes`, design-drafts-one-record.md §3). The announced keys
    # and not `listed`: a draft that has just been discarded is exactly the news
    # an editor needs and is by then no row at all.
    return {"generation": gen, "rows": _scoped(rows, scope_dir),
            "gone": sorted(gone), "drafts": _draft_changes(keys)}


@router.websocket("/api/tasks/changes/ws")
@netlog.tracked_ws("tasks-changes")
async def api_tasks_changes_ws(ws: WebSocket):
    """`/api/tasks/changes`, as requests multiplexed over one WebSocket.

    WHY A SOCKET (measured 2026-10-08). The native app's WKWebView windows
    share one data store, and WebKit allows SIX HTTP/1.1 connections per
    host:port across all of them. Every shell document — the top window, every
    embed pane, a page's `fused.tasks.watch` — parked one 25 s GET here, which
    filled the six on their own and left every other fetch queued browser-side
    behind them. WebSockets are not counted against that cap (measured, same
    day; the reason `/api/fs/events` is one, D74). So the long-poll moves onto a
    socket per document and the GET stays, unchanged, as the fallback.

    PROTOCOL. Request/response, mirroring the GET exactly — the client keeps its
    own generation cursor and its own loop:
      → ``{"id", "since", "wait", "under", "scope", "page"}`` — the GET's query
        params, plus ``page``: what `X-Fused-Page` carries (percent-encoded, as
        the header does), because a browser WebSocket cannot set headers.
      ← the GET's JSON answer plus ``"id"``; a refusal the GET would answer
        with a status is ``{"id", "error", "status"}`` on the open socket.
      → ``{"cancel": id}`` drops a request the client has stopped waiting for.
    Every request runs as its own task, so several loops (the shell's listing
    feed, a bots build, a page's scope) share one socket without queueing
    behind each other's 25 s waits; the receive loop below is what learns of a
    disconnect, and it cancels whatever is still waiting.

    ORIGIN-CHECKED (`ws_origin_ok`): a cross-site page can open a WebSocket to
    loopback with no preflight, unlike the GET's fetch, whose answer it could
    never read."""
    if not ws_origin_ok(ws):
        await ws.close(code=1008)
        return
    await ws.accept()
    send_lock = asyncio.Lock()
    inflight: dict = {}

    async def reply(payload: dict) -> None:
        # Tasks finish in any order; one frame at a time on the wire.
        async with send_lock:
            try:
                await ws.send_text(json.dumps(payload))
            except Exception:  # noqa: BLE001 — the socket went away mid-answer
                pass

    async def answer(rid, msg: dict) -> None:
        try:
            try:
                since = int(msg.get("since", -1))
                wait = float(msg.get("wait", tasks_watch.MAX_WAIT_SEC))
            except (TypeError, ValueError):
                await reply({"id": rid, "error": "since/wait: expected numbers",
                             "status": 400})
                return
            scope_dir, refusal = await run_in_threadpool(
                _scope_dir, str(msg.get("under") or ""), str(msg.get("scope") or ""),
                msg.get("page") or None)
            if refusal is not None:
                body = json.loads(bytes(refusal.body) or b"{}")
                await reply({"id": rid, "error": body.get("error") or "refused",
                             "status": refusal.status_code})
                return
            payload = await _changes(since, wait, scope_dir)
            await reply({**payload, "id": rid})
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 — the GET would have been a 500
            logger.exception("tasks changes socket: request %r failed", rid)
            await reply({"id": rid, "error": "internal error", "status": 500})
        finally:
            if inflight.get(rid) is asyncio.current_task():
                inflight.pop(rid, None)

    try:
        while True:
            frame = await ws.receive()
            if frame["type"] == "websocket.disconnect":
                break
            try:
                msg = json.loads(frame.get("text") or frame.get("bytes") or "")
            except ValueError:
                continue
            if not isinstance(msg, dict):
                continue
            if "cancel" in msg:
                cancel = msg.get("cancel")
                task = inflight.pop(cancel, None) if isinstance(cancel, (str, int)) else None
                if task is not None:
                    task.cancel()
                continue
            rid = msg.get("id")
            if not isinstance(rid, (str, int)) or rid in inflight:
                continue  # nothing to answer to, or a duplicate id
            inflight[rid] = asyncio.create_task(answer(rid, msg))
    except WebSocketDisconnect:
        pass
    finally:
        for task in list(inflight.values()):
            task.cancel()
        inflight.clear()


# `project` rides along for the sidebar's Current apps section (D487): the
# section's membership is its own store now (current_apps.py) but the running
# dot on a row still reads the pulse — which task is under which app is a
# listing fact, and a second GET /api/tasks poll from the sidebar is the
# double-poll the pulse store exists to prevent.
#
# `task_id`, `title`, `target` and `session_id` ride along for the SAME reason,
# one surface later (2026-09-03): the Notifications section draws a row per task
# that is waiting on an answer, and such a row has to print which task
# ("TASK-097") and what it is about (the title), then open the conversation —
# which is `tasks-lib.taskHref`'s pair of `session_id` and `target`. Four short
# strings on a row that is already being built is cheaper by every measure than
# the second /api/tasks poll the alternative would need, and this endpoint is
# still the compact one: it carries no entries, no messages and no description,
# which is where a task listing's weight actually is.
_PULSE_FIELDS = (
    "key", "status", "unread", "last_active", "project",
    "task_id", "icon_slot", "icon_picked", "title", "target", "session_id",
    # The desk's change detector (shell/CurrentAppsSection `pulseSignal`): the
    # sidebar refetches the projects table when a task's `happened_at` moves,
    # since that is exactly when `current_apps.observe` can have flipped a
    # row's unread. `last_active` cannot stand in — a recurring task whose run
    # finished early keeps its due time there and the digest would not move.
    "happened_at",
    # The Tasks page paints these rows before its own listing answers
    # (shell/tasks-lib provisionalTasks), and the Board's Upcoming lane sorts by
    # the next run: without it a provisional card sat at the bottom of the lane
    # and jumped into place when the listing landed. One float per row — and
    # the entry it belongs to, because the client reads the time only when it
    # can also name the entry (shell/tasks-lib namedNextRun): a time with no
    # entry is one nobody can fire, and is not sorted by.
    "next_run",
    "next_run_entry",
    "next_run_repeats",
    # ...and where the row stands in its folder's line, for the same surface and
    # the same reason: the sidebar's Current apps section says "n running, n
    # queued", and a queued row that could not say whether it runs next would
    # make the count the only thing it could print. Three short fields — a
    # number, a task id and a flag — on rows that are already being built.
    # `queue_key` and `queue_ahead_title` are deliberately NOT here: the folder
    # is what the Tasks page groups by and the title is a whole string per row,
    # and the sidebar draws neither.
    "queue_position",
    "queue_ahead",
    "queue_priority",
    # …and the session that name opens, because the sidebar's rows are links
    # too: a Notifications row already carries `session_id` and `target` for its
    # OWN thread (`taskHref`), and the row in front is the other thread a queued
    # row can send a reader to. One short string. The target is not here for the
    # same reason `queue_key` is not — the pulse carries the queued row's own
    # `target`, and a folder-key-length path per row for a link the sidebar does
    # not yet draw is weight this endpoint exists to avoid.
    "queue_ahead_session",
    # How many messages are waiting, for the sidebar's "n queued" line: the
    # count of ROWS is what that number is today, and a row that could not say
    # how much work it is holding made a task with three queued sends look like
    # one. A single integer on a row that is already being built.
    "queue_waiting",
    # "cli" (interactive terminal) / "sdk-cli" (headless — what
    # claude_agent/agent.py's spawn produces) / `None` (unknown, e.g. no
    # transcript yet) — see `_place`'s own comment. task-status-notify.ts's
    # finished-task notice gates on this: only an exact "cli" is treated as
    # "started outside our own template", and anything else, including
    # `None`, still notifies. A row missing this key entirely would be a
    # `KeyError` here, so `_place`/`_row` always set it, even to `None`.
    "entrypoint",
    # Which agent ran it, so a "Copilot finished: <title>" notice can say so
    # (D18) without a second fetch.
    "backend",
    # The canvas the task is on (`_task_canvas`), None otherwise: the
    # Notifications rows and the finished-task notice open through the same
    # door as the Tasks page (`taskHref`), and that door is the canvas page
    # for a canvas task. A small dict per row, not a path walk per click.
    "canvas",
    # The held background jobs (`_row`), `None` when there are none: a task
    # whose turn ended but whose chat still holds a background Agent, Monitor or
    # run_in_background Bash is `done` by status, and the Tasks page paints it
    # In Progress (tasks-lib `liveJobRow`). The sidebar must apply the same rule
    # or it paints running work as "finished, not read".
    "background_jobs",
    # The rail's favourites (`_row`): the Claude rail paints its star list off
    # the pulse, so the two booleans ride it.
    "starred", "starred_open", "starred_at",
    # A web chat's profile and site (`_web_of`, D1742): the rail and the
    # Notifications rows name it and open its tab without a listing fetch.
    "web",
)


# What the finished / failed / needs-input notice names a task by
# (task-status-notify `noticeTitle`): the reader's newest message, unless the
# task was renamed or summary-only titles are on. `title_mode` is ABSENT with
# its flag off, so these ride only when the row has them.
_PULSE_TITLE_FIELDS = ("title_source", "title_mode", "last_message")


def _pulse_row(row: dict) -> dict:
    out = {field: row.get(field) for field in _PULSE_FIELDS}
    for field in _PULSE_TITLE_FIELDS:
        if field not in row:
            continue
        value = row[field]
        if field == "last_message" and isinstance(value, dict):
            value = {**value, "text": str(value.get("text") or "")}
        out[field] = value
    return out


@router.get("/api/tasks/pulse")
def api_tasks_pulse():
    """The compact task facts used by the global sidebar's status pulse.

    NO DRAFTS. The sidebar's dot, its unread count and its Notifications
    section are about work that is happening; a form somebody has not finished
    is not news, and design.md puts task drafts in the List and the Board only
    — never the Cards wall, never the Calendar, and by the same reasoning never
    here (Akshil, 2026-09-11).

    `seen` is the sidebar's "seen it finished" map (`tasks_store.seen_done`),
    riding on the poll the sidebar already makes rather than a second fetch: the
    two are read together (a finished row lights until its key's stamp matches)
    and it is one small JSON read, the same cost class as the prefs read the
    listing already pays. Server-side since D1386 — see `api_tasks_seen`."""
    return {
        "tasks": [
            _pulse_row(row)
            for row in _task_rows()
            if row.get("kind") != "draft"
        ],
        "seen": tasks_store.seen_done(),
    }


def _seen_map(body) -> dict | None:
    """`body["seen"]` if it is the exact shape the store keeps — a dict of
    non-empty string keys to finite, non-bool numbers — else None.

    Hand-validated rather than a pydantic model on purpose: `dict[str, float]`
    in lax mode coerces `"5"` and `true` to numbers and answers a missing field
    with 422, and the contract is a 400 on any bad shape. Python's json also
    accepts a bare `NaN` token, hence `isfinite`."""
    if not isinstance(body, dict):
        return None
    seen = body.get("seen")
    if not isinstance(seen, dict):
        return None
    for key, at in seen.items():
        if not isinstance(key, str) or not key:
            return None
        if isinstance(at, bool) or not isinstance(at, (int, float)) \
                or not math.isfinite(at):
            return None
    return seen


@router.post("/api/tasks/seen")
def api_tasks_seen(body: Any = Body(default=None),
        x_fused: str | None = Header(default=None)):
    """Replace the sidebar's "seen it finished" map: `{seen: {key: last_active}}`.

    WHY IT IS ON THE SERVER (D1386). This map — which finished tasks the user
    has already looked at, stamped with the `last_active` they were seen at — was
    the page's localStorage (`fused-render:tasks-seen`). The desktop app walks
    ports 1777..1787 and then an ephemeral one; each port is a new browser origin
    with empty storage, so every relaunch that landed elsewhere forgot the map
    and re-announced every finished task the user had dismissed. A thing the
    user would miss across a relaunch belongs behind an API.

    WHOLE-MAP REPLACE: the client computes the next map (its `seenAfterVisit`
    already drops keys the listing no longer carries), so the server stores what
    it is given — merging would revive the keys just pruned. Two windows racing
    is last-write-wins, which is the right answer for "what I have seen".

    A CHANGED map rings `tasks_watch.notify()` with no keys: nothing on a ROW
    changed (`unread` is per-message and lives in the same file under other
    keys), but every `/api/tasks/changes` answer carries the map (`_changes`),
    so the bump is what wakes the other windows' long-polls to hear it now.
    The storage-event nudge D1386 Q4 counted on was never sent, and could not
    cross the desktop app's per-port origins anyway; an unchanged map stays
    silent, so the Tasks page re-stamping on every pulse costs nobody a wake."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    seen = _seen_map(body)
    if seen is None:
        raise HTTPException(
            status_code=400,
            detail="expected {seen: {key: number}} with non-empty string keys "
                   "and finite numbers")
    stored, changed = tasks_store.replace_seen_done(seen)
    if changed:
        tasks_watch.notify()
    return {"ok": True, "seen": stored}


class PrStatusBody(BaseModel):
    refs: list[str] = []


@router.post("/api/tasks/pr-status")
async def api_tasks_pr_status(body: PrStatusBody,
                              x_fused: str | None = Header(default=None)):
    """`{"owner/repo#n": "open"|"draft"|"merged"|"closed"|null}` for the PRs the
    Tasks page and the chat chip are showing — GitHub's answer through the
    user's `gh` token, cached (`pr_status`). POST because the list is a body,
    guarded like the other POSTs; the call blocks on the network, so it runs in
    the threadpool."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    refs = body.refs[:100]
    out = await run_in_threadpool(pr_status.fetch_statuses, refs)
    # Additive: a `_heads` key (`{ref: head branch}`) only when GitHub named
    # any; a ref can never be spelled `_heads` (it needs `/` and `#`), so the
    # flat `{ref: state}` readers are unaffected.
    heads = pr_status.head_refs(list(out))
    # Same shape for `_titles` (`{ref: PR title}`), for the popover rows.
    titles = pr_status.titles(list(out))
    extra = {**({"_heads": heads} if heads else {}), **({"_titles": titles} if titles else {})}
    return {**out, **extra} if extra else out


class PortsBody(BaseModel):
    ids: list[str] = []


@router.post("/api/tasks/ports")
async def api_tasks_ports(body: PortsBody,
                          x_fused: str | None = Header(default=None)):
    """`{"ports": {task key: [port, ...]}}` — the TCP ports each task's live
    session (and what it started) is listening on, for the rows the Workspace is
    showing. Absent keys have no live run or no listener. Not on the list payload
    (see `task_ports`); blocking lsof, so it runs in the threadpool."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    from fused_render.server import task_ports  # noqa: PLC0415

    def work() -> dict:
        agent = _agent_module()
        runs = project_queue.scan_runs(agent) if agent is not None else []
        return task_ports.ports_for(body.ids[:100], agent, runs)

    return {"ports": await run_in_threadpool(work)}


_HOLDS_COLLECT_TTL_S = 10.0
_HOLDS_COLLECT: tuple[float, int, dict] | None = None
_HOLDS_COLLECT_LOCK = threading.Lock()


def _collect_for_holds() -> dict[str, dict]:
    """`_collect()` shared across the consecutive chunk calls of one holds poll,
    and across the keystrokes (and building re-polls) of one transcript search."""
    global _HOLDS_COLLECT
    now = time.monotonic()
    gen = tasks_watch.generation()
    with _HOLDS_COLLECT_LOCK:
        hit = _HOLDS_COLLECT
        if hit is not None and now - hit[0] < _HOLDS_COLLECT_TTL_S and hit[1] == gen:
            return hit[2]
    tasks = _collect()
    with _HOLDS_COLLECT_LOCK:
        _HOLDS_COLLECT = (now, gen, tasks)
    return tasks


@router.get("/api/tasks/search")
async def api_tasks_search(q: str = Query(""), limit: int = Query(500, ge=1, le=5000),
                           refresh: bool = Query(True)):
    """`{"tokens", "hits": [{key, snippet, count, tokens}], "building", "error",
    "refreshing", "indexed", "total"}` — the tasks whose CONVERSATION (typed
    prose and Claude's text, `tasks_search`) holds any of `q`'s tokens (words,
    or a `"quoted phrase"`, three characters or more; folded substring). Each
    hit names which tokens (indexes into `tokens`) its conversation holds: the
    Tasks page ANDs every token across a row's own fields and this answer, so
    one word may be in the title and the next only in the thread.

    Keys are the listing's: a transcript counts only as the file `_collect`
    filed its task on (a session's stub twin answers nothing), and archived
    tasks are included — the page's Status facet decides. Below three
    characters there is no trigram to look up, so no hits. The first call
    starts the index's background build; `building` stays true until this
    process's first pass ends and the page re-asks meanwhile; `refreshing`
    (any pass running, a later incremental one too) earns one more ask after
    it. `error` is a failed pass or query; `building` is then false, so nobody
    polls forever. `refresh=0` (the page's re-asks) only READS: no pass and no
    key-map refresh is started for it, so polling waits out the one the first
    ask found or started instead of starting the next — unless no pass runs and
    the index was never built (`tasks_search.ensure_started`) (D1608)."""

    def work() -> dict:
        if refresh:
            tasks_search.ensure_fresh()
        else:
            tasks_search.ensure_started()  # never "building" with nothing running
        query = q.strip()[:tasks_search.MAX_QUERY]
        tokens = tasks_search.lookup_tokens(query)
        if not tokens:
            return {"tokens": [], "hits": [], **tasks_search.status()}
        keys = _search_keys(refresh)
        status = _search_status()
        hits, ready, failed = tasks_search.query(query, keys, limit)
        if not ready and not status["error"]:
            status["building"] = True  # the file or its schema is not there yet
        if failed:
            status["error"] = True
            status["building"] = False
        return {"tokens": tokens, "hits": hits, **status}

    return await run_in_threadpool(work)


@router.get("/api/tasks/{key}/search")
async def api_task_search(key: str, q: str = Query(""), limit: int = Query(200, ge=1, le=2000),
                          refresh: bool = Query(True)):
    """`{"messages": [{role, at, snippet, anchor, tokens}], "total", "building",
    "refreshing", "error"}` — the messages of ONE task's conversation that hold every token
    it holds, else any (`tasks_search.task_messages`): most tokens first, then
    newest. The
    Tasks page's search accordion fetches it when a result row is expanded;
    `anchor` is the turn its chat lands on (`msg=`). 404 for a key the listing
    does not file on a transcript (D1608). `refresh=0`: as
    `api_tasks_search`'s."""

    def work():
        if refresh:
            tasks_search.ensure_fresh()
        else:
            tasks_search.ensure_started()  # never "building" with nothing running
        keys = _search_keys(refresh)
        status = _search_status()
        path = next((p for p, k in keys.items() if k == key), None)
        if path is None:
            return None
        messages, total, ready, failed = tasks_search.task_messages(
            q.strip()[:tasks_search.MAX_QUERY], path, limit)
        # `refreshing`: a pass (or the key map) is catching up, so this answer
        # may grow — the accordion asks again rather than caching it.
        return {"messages": messages, "total": total,
                "building": status["building"] or not ready,
                "refreshing": status["refreshing"],
                "error": status["error"] or failed}

    answer = await run_in_threadpool(work)
    if answer is None:
        raise HTTPException(status_code=404, detail=f"no transcript task with key {key!r}")
    return answer


_SEARCH_COLLECT_LOCK = threading.Lock()
_SEARCH_COLLECT_STATE = threading.Lock()
_SEARCH_KEYS: tuple[float, dict[str, str]] | None = None
_SEARCH_KEYS_TTL_S = 15.0


def _search_keys(refresh: bool = True) -> dict[str, str]:
    """transcript path -> task key, as `_collect` files them, for the search.

    `_collect()` costs ~0.5 s on the owner's machine, and the holds route's
    shared cache (`_collect_for_holds`) is dropped whenever the tasks watcher's
    generation moves — which, with any session live, is every few seconds, so
    nearly every search paid it ("the api" took 0.8 s end to end, 0.2 s of it
    the query). The map only changes when a task appears, is deleted or is
    re-filed, so it is held `_SEARCH_KEYS_TTL_S` regardless of the generation:
    a brand-new task can be searched by its conversation that much later (its
    row still matches on what it prints at once). SINGLE-FLIGHT: a burst of
    searches on a miss pays one collect.

    STALE WHILE IT REFRESHES (D1608): an expired map is still answered from,
    and a background thread re-collects it. Waiting on it put a 1.2-3 s
    collect (more beside an index pass) inside every fifteenth second's
    search — the Detailed view sat on the last query's results that long.
    Only the very first search of a process waits. A re-ask (`refresh`
    false) never starts the refresh: it is waiting for one to end."""
    global _SEARCH_KEYS
    hit = _SEARCH_KEYS
    if hit is not None:
        if refresh and time.monotonic() - hit[0] >= _SEARCH_KEYS_TTL_S:
            _refresh_search_keys_soon()
        return hit[1]
    with _SEARCH_COLLECT_LOCK:
        hit = _SEARCH_KEYS
        return hit[1] if hit is not None else _collect_search_keys()


def _collect_search_keys() -> dict[str, str]:
    """Collect the map now and keep it (the caller holds the collect lock)."""
    global _SEARCH_KEYS
    tasks = _collect_for_holds()
    keys = {task["path"]: key for key, task in tasks.items() if task.get("path")}
    _SEARCH_KEYS = (time.monotonic(), keys)
    return keys


_SEARCH_KEYS_REFRESHING = threading.Event()


def _search_status() -> dict:
    """`tasks_search.status()`, with the KEY MAP's refresh counted as
    `refreshing` (review, PR #2797): a task the expired map does not name yet
    answers nothing until the refresh lands, and the page re-asks only while
    something says it is catching up. Read after `_search_keys()`, which is
    what starts that refresh."""
    status = tasks_search.status()
    if _SEARCH_KEYS_REFRESHING.is_set():
        status["refreshing"] = True
    return status


def _refresh_search_keys_soon() -> None:
    """Re-collect the map in the background, one refresh at a time."""
    with _SEARCH_COLLECT_STATE:
        if _SEARCH_KEYS_REFRESHING.is_set():
            return
        _SEARCH_KEYS_REFRESHING.set()

    def run() -> None:
        try:
            with _SEARCH_COLLECT_LOCK:
                _collect_search_keys()
        except Exception:  # noqa: BLE001 - the stale map keeps answering
            logger.warning("tasks search: key map refresh failed", exc_info=True)
        finally:
            _SEARCH_KEYS_REFRESHING.clear()

    threading.Thread(target=run, name="tasks-search-keys", daemon=True).start()


@router.post("/api/tasks/holds")
async def api_tasks_holds(body: PortsBody,
                          x_fused: str | None = Header(default=None)):
    """`{"holds": {task key: [{path, dirty_files, tracked_dirty, unpushed,
    reasons}]}}` — what
    each task's RECORDED worktrees would lose if removed (`task_teardown`), for
    the Workspace row's "3 uncommitted · 2 unpushed" marker. `tracked_dirty`
    is `dirty_files` minus untracked paths; the card counts only it. Tasks with
    no recorded worktree (or whose folders are gone) are absent. `dirty_files` /
    `tracked_dirty` / `unpushed` are null when git could not answer, and `reasons` then says
    `unknown`. Off the list payload, in the threadpool.

    The client polls EVERY open key (the grouping needs them all), in chunks of
    100 ids. Each chunk used to pay its own full `_collect()`, so the collected
    result is shared for `_HOLDS_COLLECT_TTL_S` (and dropped the moment the tasks
    watcher's generation moves), and each worktree's git answer has its own
    ~10 s cache in `task_teardown.holds_for`."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    from fused_render.server import task_teardown  # noqa: PLC0415

    def work() -> dict:
        tasks = _collect_for_holds()
        out: dict = {}
        for key in dict.fromkeys(body.ids[:100]):
            task = tasks.get(key)
            if task is None:
                continue
            rows = task_teardown.holds_for(_recorded_worktrees(task))
            if rows:
                out[key] = rows
        return out

    return {"holds": await run_in_threadpool(work)}


def _unarchive_for_reply(key: str, session_id: str = "") -> bool:
    """A reply to an archived task files it back (Workspace scope, exception 2).

    The revival rule (`_revived`) only notices a message that RAN after the
    filing, which is a poll or two behind the reader typing, and a turn that was
    already in flight when the task was filed never revives it at all. So the
    two doors a reply comes through (the sender's own `POST /api/tasks/running`
    and the page's follow-up route) say it outright: drop the filing now.

    Only the filing goes, exactly as `api_task_unarchive` does it — a note, a
    tag or a read mark on the session stays. True when there was one to drop;
    best-effort, since a filing we could not drop costs one poll of the row
    still reading Archive and is never worth failing the send over."""
    dropped = False
    try:
        if session_id:
            # ONLY AN ARCHIVE FILING GOES. `done` and `in_progress` are pins the
            # reader set by hand; a reply is no reason to lift them.
            rec = sessions._load_state("triage.json").get(session_id)
            if isinstance(rec, dict) and rec.get("status") == _FILED:
                dropped = bool(sessions.clear_triage(session_id))
        if not session_id or tasks_store.pending_entry(key):
            dropped = bool(tasks_store.clear_archived(key)) or dropped
    except Exception:  # noqa: BLE001 — see above
        logger.debug("reply: could not drop the filing of %s", key,
                     exc_info=True)
        return False
    if dropped:
        tasks_watch.notify({key, session_id} - {""})
    return dropped


class RunningPatch(BaseModel):
    session_id: str
    # The client's `Date.now()` at send (`run-controller.ts` `noteTurnRunning`).
    # Optional so an older client, or a direct call, still works — see
    # `tasks_watch.mark_running`'s stale-turn check, which only runs when this
    # is present.
    turn: float | None = None
    # THE WORDS THAT WERE SENT, and the file they were sent about. Both
    # optional and both defaulting to "" rather than None: a caller that only
    # wants the liveness floor sends neither and gets exactly the mark this
    # endpoint has always made. With them, the mark is enough to BE a row — the
    # message the listing shows, and the project it belongs to — for the
    # seconds before anything reaches disk. See `tasks_watch.mark_running`.
    text: str = ""
    file: str = ""


@router.post("/api/tasks/running")
def api_task_running(patch: RunningPatch,
        x_fused: str | None = Header(default=None)):
    """A turn just started on this session — said by the page that sent it.

    THE ONE FACT NO FILE CARRIES IN TIME. A chat sent from this app runs
    `claude -p` through `/api/run`, which means the turn begins in another
    process entirely: this server has no route it could hang the news on, and
    the CLI's own registry row lands two to four seconds later. So the sender
    says it, once, at the moment it sends — `run-controller.ts`, beside the
    `announceTasksChanged` it already fires on both turn boundaries.

    A FLOOR WITH A FUSE, not a status (tasks_watch.mark_running): it expires by
    itself, and a registry that says `busy` replaces it the moment it appears.
    Nothing here can pin a row open — the worst a wrong or malicious call can do
    is spin one ring for fifteen seconds.

    A session id with no task row yet is not an error: a brand-new chat's
    transcript may not exist when its first turn starts, and the mark is simply
    waiting for it. Hence no 404 and no lookup — this endpoint does not read the
    listing at all.

    `turn` lets `tasks_watch.mark_running` recognize a running POST that lost
    the race to its own turn's `/api/tasks/idle` call (two independent
    fetches; nothing here orders their arrival) and drop it, rather than
    reopening a row a later idle call already closed (bugbot #1163).

    `text` and `file` are what the sender SAID and what it said it about, and
    they turn this from a floor under a row into the row itself: a brand-new
    chat has no transcript, no entry and no session on disk for its first
    seconds, so without them the send is a task nothing can list. With them the
    listing has a placeholder — keyed by the session the turn runs in, which is
    what `POST /api/run` hands the page back — that the transcript then simply
    becomes. Both are optional and neither can pin anything: they live and die
    with the mark, and the worst a wrong call does is show one wrong line for
    fifteen seconds in a row that then disappears.
    """
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    session_id = patch.session_id.strip()
    if not session_id:
        raise HTTPException(status_code=400, detail="missing session_id")
    tasks_watch.mark_running(session_id, turn=patch.turn,
                             text=patch.text.strip(), file=patch.file.strip())
    # A turn starting on an archived task is a reply: the filing goes now.
    _unarchive_for_reply(session_id, session_id)
    return {"ok": True, "session_id": session_id}


class IdlePatch(BaseModel):
    session_id: str
    # The other half of `RunningPatch.turn` — see `tasks_watch.mark_idle`.
    turn: float | None = None


@router.post("/api/tasks/idle")
def api_task_idle(patch: IdlePatch,
        x_fused: str | None = Header(default=None)):
    """A turn just ENDED on this session — said by the page that sent it.

    The other half of `/api/tasks/running`, and for the same reason: the CLI
    running out of process means this server learns a turn is OVER from a
    registry row disappearing (up to a tick late) or from the mark's own
    fifteen-second fuse — both far slower than the page that watched the reply
    arrive. `run-controller.ts` calls this at every turn boundary the poll
    loop's own `finally` sees (a final result, a stop, an error), the same
    place `noteChatActivity` already fires from.

    Retires the send's mark at once (`tasks_watch.mark_idle`) — a FAST turn no
    longer has to sit in a running ring for whatever was left of the mark's
    window. Best-effort like its counterpart: a call that never arrives (a
    closed tab) leaves the registry-corroborated stand-down and the TTL as the
    fallback, so nothing here can pin a row running or wrongly mark one done —
    the worst a wrong or malicious call does is retire a mark early, and the
    registry/tail reading underneath is what a listing shows once it is gone.

    `turn` is kept as the floor a later, out-of-order `mark_running` for this
    same turn is measured against (`tasks_watch.mark_running`).
    """
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    session_id = patch.session_id.strip()
    if not session_id:
        raise HTTPException(status_code=400, detail="missing session_id")
    tasks_watch.mark_idle(session_id, turn=patch.turn)
    return {"ok": True, "session_id": session_id}


def _thread(task: dict, read: dict, now: float) -> list[dict]:
    """One task's whole thread, oldest first, ids and unread flags set."""
    live, _active, _marked = _live(task["path"], now, task["session_id"])
    prompts = _full_prompts(task["path"]) if task["path"] else []
    messages = _merge(prompts, task["entries"])
    # The live send is part of the thread here for the same reason it is part
    # of the listing row: "Show more" on a row that reads "running, on these
    # words" must show those words, not an empty thread until the transcript
    # lands (bugbot). Same fold, same dedupe.
    if task.get("sent") and _fold_sent_mark(messages, task["sent"]):
        # Numbered like the listing numbers it — the next id after everything
        # on disk — so "mark this one read" and the unread recount can name it
        # (bugbot). It is the newest by construction: `_merge` sorted the rest
        # ascending and the mark's `at` is the moment of the send.
        messages[-1]["message_id"] = tasks_store.format_message_id(len(messages))
    _turn_of_newest_chat(messages, live,
                         dead=_dead_turn(prompts, task["session_id"], live))
    _mark_unread(messages, task["key"], read)
    return messages


@router.get("/api/tasks/{key}/messages")
def api_task_messages(key: str):
    """One task's FULL thread, newest first — the "Show more" endpoint.

    Allowed to be expensive in the way the listing is not: it parses the whole
    transcript, which is affordable precisely because it happens for the one
    thread a user opened.
    """
    tasks = _collect()
    task = tasks.get(key)
    if task is None:
        raise HTTPException(status_code=404, detail=f"no task with key {key!r}")
    _place(task)
    messages = _thread(task, tasks_store.read_state(), time.time())
    return {"messages": list(reversed(messages))}


# ----------------------------------------------------------- export (D1390)
#
# `GET /api/tasks/{key}/export?format=md|json` — one task's WHOLE transcript
# as a file. The kebab's "Download transcript" row and a bot's
# `fused.tasks.export(key)` both land here. Two shapes, one source:
#
#   md    the conversation as Markdown, the layout the Bots page already
#         exports its own transcripts in (`bots/store.export_markdown`), so a
#         reader who has seen one of ours can read the other.
#   json  the parsed turns the chat itself restores from (`agent._history`:
#         `turns` of {role, text, segments, uuid, ts}) under a small header —
#         NOT the raw JSONL under ~/.claude, whose row shapes are Claude
#         Code's to change.
#
# Read from the transcript PATH the row already resolved (`task["path"]`), so
# a task whose folder is gone still exports.
_EXPORT_FORMATS = ("md", "json")


def _export_name(task: dict, fmt: str) -> str:
    """`<title-slug>-<session8>.<fmt>`, every part ASCII-safe for a header."""
    def safe(text: str) -> str:
        return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    slug = safe(str(task.get("title") or ""))[:40]
    sid = safe(str(task.get("session_id") or ""))[:8]
    return "-".join(p for p in (slug or "transcript", sid) if p) + "." + fmt


def _export_stamp(ts) -> str:
    """` · YYYY-MM-DD HH:MM`, or "" for a missing or unusable stamp."""
    if not isinstance(ts, (int, float)) or ts <= 0:
        return ""
    try:
        return " · " + time.strftime("%Y-%m-%d %H:%M", time.localtime(ts))
    except (OverflowError, OSError, ValueError):
        return ""


def _quoted(body: str, italic: bool = False) -> list[str]:
    """A block quote that covers EVERY line, not just the first."""
    return [("> _" + line + "_" if italic and line.strip() else "> " + line).rstrip()
            for line in body.split("\n")]


def _export_tool_extra(seg: dict, inp: dict) -> list[str]:
    """The lines under one tool bullet that say what a summary cannot: the
    Bash COMMAND that ran (a description such as "Push the canvas" does not
    show whether it was a plain `fused ...` or a compound the pre-approval
    misses), and, for a call that failed or was refused, why — a permission
    refusal is the first thing a reader of an export is looking for."""
    out: list[str] = []
    command = inp.get("command") if seg.get("name") == "Bash" else None
    if isinstance(command, str) and command.strip():
        body = command.strip()
        if len(body) > 2000:
            body = body[:2000] + " …"
        # A fence longer than any run of backticks inside the command.
        fence = "`" * max(3, 1 + max(
            (len(run) for run in re.findall(r"`+", body)), default=0))
        out += ["  " + fence] + ["  " + line for line in body.split("\n")] + ["  " + fence]
    denied = seg.get("denied") if isinstance(seg.get("denied"), dict) else None
    if denied is not None:
        reason = " ".join(str(denied.get("reason") or "").split())
        out.append("  - refused by the auto mode classifier"
                   + (f": {reason[:400]}" if reason else ""))
    elif seg.get("status") == "error":
        first = next((line.strip() for line in
                      str(seg.get("output") or "").split("\n") if line.strip()), "")
        if first:
            out.append(f"  - failed: {first[:400]}")
    return out


def _export_markdown(task: dict, turns: list[dict], backend: str) -> str:
    """The turns as Markdown, in the Bots export's vocabulary. Lossy by
    design (tool results are not inlined); `format=json` is the full record."""
    who = {"copilot": "Copilot", "codex": "Codex",
           "gemini": "Gemini", "opencode": "OpenCode",
           "cursor": "Cursor"}.get(str(backend or ""), "Claude")
    title = " ".join(str(task.get("title") or "Task").split())
    out = [f"# {title} — transcript", ""]
    if task.get("target"):
        out.append(f"Folder: {task['target']}  ")
    out += [f"Session: {task.get('session_id', '')}", ""]
    for turn in turns:
        role = turn.get("role")
        text = str(turn.get("text") or "").rstrip()
        stamp = _export_stamp(turn.get("ts"))
        if role == "user":
            out += [f"**You**{stamp}", "", text, ""]
            continue
        if role != "assistant":
            if text:
                out += _quoted(text) + [""]
            continue
        out += [f"**{who}**{stamp}", ""]
        segments = turn.get("segments") or []
        if not segments and text:
            out += [text, ""]
        in_tools = False
        for seg in segments:
            kind = seg.get("kind")
            body = str(seg.get("text") or "").rstrip()
            if kind == "tool":
                # The one line a reader needs: the call's own summary, else
                # what the tool was pointed at (Bash's description/command,
                # a file tool's path), never the whole input.
                inp = seg.get("input") if isinstance(seg.get("input"), dict) else {}
                detail = str(seg.get("detail") or inp.get("description")
                             or inp.get("file_path") or inp.get("command")
                             or inp.get("pattern") or "").strip().split("\n")[0][:160]
                out.append(f"- `{seg.get('name') or 'tool'}` {detail}".rstrip())
                out += _export_tool_extra(seg, inp)
                in_tools = True
                continue
            if not body:
                continue
            if in_tools:
                # Close the tool list, or the next paragraph reads as a lazy
                # continuation of its last bullet.
                out.append("")
                in_tools = False
            if kind == "thinking":
                out += _quoted(body, italic=True) + [""]
            elif kind == "notice":
                out += _quoted(body) + [""]
            else:
                out += [body, ""]
        if in_tools:
            out.append("")
    return "\n".join(out) + "\n"


@router.get("/api/tasks/{key}/export")
def api_task_export(key: str, format: str = "md"):
    """One task's whole transcript as a downloadable file — see above."""
    fmt = (format or "md").lower()
    if fmt not in _EXPORT_FORMATS:
        raise HTTPException(status_code=400, detail="format must be md or json")
    tasks = _collect()
    task = tasks.get(key)
    if task is None:
        raise HTTPException(status_code=404, detail=f"no task with key {key!r}")
    if not task.get("session_id"):
        raise HTTPException(status_code=409,
                            detail="that task has not started a session yet")
    # A session named only by a send mark or a scheduled entry: it started,
    # but there is no transcript on disk to export.
    if not task.get("path"):
        raise HTTPException(status_code=404, detail="that task's transcript is gone")
    agent = _agent_module()
    if agent is None:
        raise HTTPException(status_code=503, detail="the claude agent module did not load")
    _place(task)
    # Named the way the listing names it (`_row`), so the file a reader saves
    # is called what the row they pressed was called.
    record = _scan(task["path"])
    task["title"], _source = _title(task, record, task.get("first_prompt") or "")
    if not os.path.isfile(task["path"]):
        raise HTTPException(status_code=404, detail="that task's transcript is gone")
    try:
        history = agent._history(task.get("target") or "", task["session_id"],
                                 transcript=task["path"])
    except OSError as e:
        raise HTTPException(status_code=500,
                            detail=f"could not read the transcript: {e}") from e
    turns = list(history.get("turns") or []) if isinstance(history, dict) else []
    backend = str(history.get("backend") or "") if isinstance(history, dict) else ""
    name = _export_name(task, fmt)
    headers = {"Content-Disposition": f'attachment; filename="{name}"',
               "Cache-Control": "no-store"}
    if fmt == "json":
        payload = {"key": task["key"], "title": task.get("title") or "",
                   "target": task.get("target") or "",
                   "session_id": task["session_id"], "backend": backend,
                   "turns": turns}
        return Response(json.dumps(payload, ensure_ascii=False, indent=1),
                        media_type="application/json", headers=headers)
    return Response(_export_markdown(task, turns, backend),
                    media_type="text/markdown; charset=utf-8", headers=headers)


# How far outside the asked-for window a scheduled entry is still considered a
# candidate. The window is filtered EXACTLY, on each built message's final `at`
# — and since `at` is now the entry's own due time and the join can no longer
# move it (see `_entry_at`), the two agree and this slack is belt-and-braces:
# it costs at most a few extra threads parsed, and it is what keeps a store
# whose `due` a human has hand-edited mid-parse from silently under-drawing.
_WINDOW_SLACK_S = 86400.0


@router.get("/api/tasks/scheduled")
def api_tasks_scheduled(window_from: float = Query(..., alias="from"),
                        to: float = Query(...)):
    """Every SCHEDULED message due in a window — what the calendar draws.

    The listing carries three messages per task, which is right for an
    accordion and wrong for a time axis: a task whose runs fall outside its last
    three messages would simply not be drawn on those days, and the design's
    hourly case (one chip carrying `+23`) could never occur at all. So the
    calendar asks by WINDOW instead, and gets everything in it.

    **Complete for the window, by contract.** The client replaces a task's
    messages for these bounds with what comes back, so a partial answer silently
    drops chips. Every scheduled message a task has inside the bounds is here.

    `from` is inclusive and `to` exclusive, in epoch seconds — the client sends
    local-midnight bounds because its columns are local days, and the message at
    23:59 on the last column has to survive.

    Chat messages never appear: a typed message has no time the calendar could
    place it at, only the one it happened to be typed at.

    Allowed to be more expensive than the listing — it parses whole threads —
    but it is called on every arrow press, so it is cached. The key carries the
    bounds (the window is a QUERY, not a file) alongside a signature of what
    could change the answer: the size of each thread's transcript, and the state
    of each of its scheduled entries.

    A task that is no longer a task (`_is_task`) has no chips here either — the
    collection this reads has already dropped it. That is the point of deciding
    it once: a cancelled never-run message still drawing a chip for a task the
    listing does not contain would be a visible disagreement between two views
    of the same store, and the chip's own row would be unreachable.

    Projected future occurrences of a recurring rule are deliberately NOT here.
    The client synthesises those from `/api/schedule`'s `upcoming[]`, which is
    tested and working; this endpoint answers for messages that exist.
    """
    if not to > window_from:
        # An inverted or empty window is a question with an empty answer, not an
        # error: the calendar can ask for one while it is still settling on its
        # bounds.
        return {"items": []}

    tasks = _collect()
    candidates = [
        task for task in tasks.values()
        if any(window_from - _WINDOW_SLACK_S <= _entry_at(entry)
               < to + _WINDOW_SLACK_S for entry in task["entries"])
    ]
    signature = []
    for task in candidates:
        size = -1
        if task["path"]:
            try:
                size = os.path.getsize(task["path"])
            except OSError:
                size = -1
        signature.append((
            task["key"], size,
            tuple((str(e.get("id") or ""), str(e.get("state") or ""),
                   str(e.get("due") or ""), str(e.get("fired") or ""),
                   str(e.get("turn") or "")) for e in task["entries"])))
    cache_key = (window_from, to, tuple(signature))
    cached = _WINDOW.get(cache_key)
    if cached is not None:
        return {"items": cached}

    read = tasks_store.read_state()
    now = time.time()
    items = []
    for task in candidates:
        try:
            _place(task)
            messages = _thread(task, read, now)
        except (OSError, ValueError, KeyError, TypeError):
            continue  # one unreadable thread, not an unreadable calendar
        for message in messages:
            if message["kind"] != "scheduled":
                continue
            if window_from <= message["at"] < to:
                items.append({"task_key": task["key"], "message": message})
    items.sort(key=lambda item: item["message"]["at"])
    if len(_WINDOW) >= _WINDOW_MAX:
        _WINDOW.clear()
    _WINDOW[cache_key] = items
    return {"items": items}


class ReadPatch(BaseModel):
    key: str
    # ONE message, or — with `all` — every message in the task. Exactly one of
    # the two, and `message_id` stays optional rather than becoming a magic
    # empty string: a request that names neither is a client bug and is told so
    # (400) rather than quietly clearing a whole thread.
    message_id: str | None = None
    all: bool = False
    # THE OTHER WAY (owner, 2026-12-11: the rail's right-click "Mark as
    # unread"): with `unread`, the task's NEWEST message that has happened
    # reads unread again — alone, never with `message_id` or `all`.
    unread: bool = False


@router.post("/api/tasks/read")
def api_task_read(patch: ReadPatch,
        x_fused: str | None = Header(default=None)):
    """Mark ONE message read — or the WHOLE task — and report what is left.

    One message is the default and still means only that message: the user
    clicked MSG-003 and scrolled to it, which says nothing about the MSG-002 they
    skipped, and `tasks_store` keeps an explicit set for exactly this reason.

    `{"key": ..., "all": true}` is the other ask, and it is the same endpoint
    rather than a sibling because it is the same sentence with a different
    object: this verb has always been "mark read", and the only thing that
    changed is how much. It stays ONE request either way — a task with 89
    messages was 89 posts and 89 recounts through the per-message route, which
    is what made "clear this task" something a person did by clicking through
    every row.

    Both are exact. The whole-task branch enumerates the thread and marks the
    messages that are actually unread, so a message still PENDING is left alone
    (it has not happened, so there is nothing to have missed) and cannot come
    back already-read when it fires.
    """
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    key = patch.key.strip()
    if not key:
        raise HTTPException(status_code=400, detail="missing task key")

    if patch.unread:
        if patch.message_id or patch.all:
            raise HTTPException(
                status_code=400,
                detail="send unread alone, not with message_id or all")
        return _unread_newest(key)

    if patch.all:
        if patch.message_id:
            raise HTTPException(
                status_code=400,
                detail="send message_id or all, not both")
        return _read_whole_task(key)

    if patch.message_id is None:
        raise HTTPException(
            status_code=400,
            detail="missing message_id (or all: true to mark the task read)")
    number = tasks_store.message_number(patch.message_id)
    if number <= 0:
        raise HTTPException(
            status_code=400,
            detail=f"message_id: expected MSG-nnn, got {patch.message_id!r}")

    tasks_store.mark_read(key, patch.message_id)
    # THE BADGE IS A LISTED FACT, so the other windows have to be told. `unread`
    # rides on every row (`_unread_count`) and feeds the sidebar's own dot
    # (`/api/tasks/pulse`), and this was the one mutation in this router that
    # changed a row without ringing: reading a message on the Tasks page left a
    # second window, and the rail, counting it for up to a full poll. Every
    # other verb here already announces itself — archive, unarchive, delete,
    # erase — and this is the same kind of write.
    tasks_watch.notify({key})

    # Recounted from the thread rather than decremented, so the badge the page
    # paints is the truth on disk and not an optimistic guess that drifts.
    task = _collect().get(key)
    if task is None:
        return {"ok": True, "unread": 0}
    _place(task)
    messages = _thread(task, tasks_store.read_state(), time.time())
    return {"ok": True,
            "unread": sum(1 for m in messages if m["unread"])}


def _unread_newest(key: str) -> dict:
    """Mark a task's newest message that has HAPPENED unread again
    (`tasks_store.mark_unread`), and report the count — read back off disk,
    as the read branches do. Nothing has happened (or the task is gone):
    nothing is written."""
    task = _collect().get(key)
    if task is None:
        return {"ok": True, "unread": 0}
    _place(task)
    messages = _thread(task, tasks_store.read_state(), time.time())
    happened = [m for m in messages if m["state"] not in (
        "pending", "sending", "cancelled", "skipped")]
    if not happened:
        return {"ok": True, "unread": sum(1 for m in messages if m["unread"])}
    newest = max(happened,
                 key=lambda m: tasks_store.message_number(m["message_id"]))
    if not newest["unread"]:
        tasks_store.mark_unread(
            key, newest["message_id"],
            unhappened={m["message_id"] for m in messages
                        if m not in happened})
        _mark_unread(messages, key, tasks_store.read_state())
        tasks_watch.notify({key})
    return {"ok": True, "unread": sum(1 for m in messages if m["unread"])}


def _read_whole_task(key: str) -> dict:
    """Mark every message of one task read, in one store write.

    The thread is parsed FIRST because it is what defines the mark: the ids come
    from the messages that are unread right now, not from a count, so nothing
    that has yet to happen is swept in. `_mark_unread` is then re-run over the
    same list to recount — the same "read it back off disk" rule the
    per-message branch follows, and for the same reason: the number the page
    paints has to be the store's answer, not an optimistic guess.

    A task that has gone (deleted transcript, expired pending entry) is not an
    error and writes nothing: a whole-task mark is defined by a thread, and there
    is no thread to define it.
    """
    task = _collect().get(key)
    if task is None:
        return {"ok": True, "unread": 0}
    _place(task)
    now = time.time()
    messages = _thread(task, tasks_store.read_state(), now)
    unread_ids = [m["message_id"] for m in messages if m["unread"]]
    if unread_ids:
        tasks_store.mark_read_many(key, unread_ids)
        _mark_unread(messages, key, tasks_store.read_state())
        # Same ring as the per-message branch above, and only when something
        # actually moved: a whole-task mark on a task with nothing unread is a
        # no-op on disk and must not cost every watcher a redraw.
        tasks_watch.notify({key})
    return {"ok": True, "unread": sum(1 for m in messages if m["unread"])}


# ------------------------------------------------------- what a chat runs with
#
# The pill's own write. The composer ranks its two selectors
# `record > param > detected > pref > constant` (apps/claude/ui/composer-defaults)
# and everything left of `detected` used to be URL params alone — which meant a
# pick was remembered by the ADDRESS BAR and nothing else. Leave the page and it
# was gone; come back through a different door (the Tasks peek, its Open button,
# a row, the chat list, a bare URL) and detection answered instead, off whatever
# transcript in that folder had run most recently. That is how a task created
# with haiku/low opened on fable/max (Akshil, 2026-09-18).
#
# So a pick is a WRITE now, to the same store the spawn path writes
# (`agent._start` / `_send` record what they actually launched with), and every
# door reads that one record. `session_id` rather than a task key because this
# is a fact about a CONVERSATION — most chats are not tasks, and the ones that
# are share the id anyway.

# What `effort` may be — the claude composer's EFFORTS list, and `""` for "not
# saying", which is how a pick of the model alone reaches this. The model is
# NOT checked against a list here: the CLI is the authority on what `--model`
# takes, no Python vocabulary in this package tracks it, and a server list that
# did not know an id would refuse a model the CLI runs happily.
# The shape is checked instead — this string is stored, read back and shown, and
# the two readers that turn it into a selected pill validate against the list
# THEY offer (`agent._defaults`, the composer's own `pick`).
_VALID_EFFORTS = ("", "low", "medium", "high", "xhigh", "max")
_MODEL_SHAPE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")


_VALID_PERMISSIONS = ("plan", "prompt", "acceptEdits", "auto")


class SettingsPatch(BaseModel):
    session_id: str
    model: str = ""
    effort: str = ""
    # "claude" | "copilot" | "codex" | "gemini" | "" (not saying). Recorded once by the
    # spawn that starts a conversation; a later POST naming the same value is
    # a no-op and one naming another is refused — the backend never changes
    # (D2).
    backend: str = ""
    # The Approvals pill: plan | prompt | acceptEdits | auto, "" (not saying).
    permission: str = ""


def _settings_session_id(raw: str) -> str:
    """The one id check both settings doors make.

    `agent._defaults` refuses ids with separators or a leading dot before it
    reads anything, so a record filed under one would never be read back — and a
    READ of one is equally a question no store can answer. Same shape the
    running-mark endpoint demands, said once so the two doors cannot drift."""
    session_id = (raw or "").strip()
    if not session_id:
        raise HTTPException(status_code=400, detail="missing session_id")
    if not _SESSION_ID_SHAPE.match(session_id) or session_id in (".", ".."):
        raise HTTPException(status_code=400,
                            detail=f"invalid session_id {session_id!r}")
    return session_id


@router.get("/api/tasks/settings")
def api_task_settings_read(session_id: str = ""):
    """WHAT THIS CONVERSATION IS RECORDED AS RUNNING WITH, in one file read.

    THE FAST HALF OF THE COMPOSER'S RANKING, and it exists because the slow one
    was the whole latency. The pills' record used to arrive only on
    `runAgent(agentDir, "defaults")` — a POST /api/run that SPAWNS agent.py as a
    subprocess and scans a transcript tail, seconds of work — so every open of a
    chat painted the constant default (or the URL seed) first and flipped to the
    recorded value two or three seconds later (Akshil, 2026-09-19: "when I come
    to the page after 2-3 seconds it flips, same when I reload").

    The record itself is one JSON file this process already reads on every
    listing (`tasks_store.settings_state`), so it never needed the subprocess at
    all. The `defaults` read stays for what only it can answer — the
    transcript/folder ladder for a field this record left "" — and this door
    answers the rank ABOVE it in milliseconds.

    "" FOR A FIELD THIS STORE HAS NO ANSWER FOR, and that is the load-bearing
    answer: it means "no record", which is precisely what leaves detection and
    the composer's own constants speaking. An unknown session is `{"", ""}` and
    not a 404 — a conversation with nothing recorded and a conversation that
    never existed are the same fact to the asker.

    Folded through `_display_model` like every other way out of this module, so
    a chat recorded under the retired pinned Fable id reads as `fable` and opens
    on the row the picker now offers instead of a blank pill.
    """
    session_id = _settings_session_id(session_id)
    state = tasks_store.settings_state()
    model, effort = tasks_store.session_settings(state, session_id)
    # "" for an unrecorded backend, like the other two: this door answers
    # what the RECORD says, and the row (`_row_backend`) is where the root
    # fills the gap for a session that predates the field.
    return {"model": _display_model(model), "effort": effort,
            "backend": tasks_store.session_backend(state, session_id),
            "permission": tasks_store.session_permission(state, session_id)}


@router.post("/api/tasks/settings")
def api_task_settings(patch: SettingsPatch,
        x_fused: str | None = Header(default=None)):
    """Record which model this conversation runs with, and how hard it thinks.

    ONLY THE FIELDS GIVEN. An empty `model` means "I am not saying anything
    about the model", not "the model is nothing": the pills are two separate
    picks, and one must not erase what the other — or the spawn that started
    this chat — already knew. `tasks_store.record_settings` keeps that
    invariant; this endpoint only checks the words.

    Answers with the record as stored, so a client that wants to know what it
    now says does not have to guess or re-read the listing.
    """
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    # The shape the readers accept: a record filed under an id no reader will
    # ever look up is dead weight in a file that is read on every listing.
    session_id = _settings_session_id(patch.session_id)
    model = patch.model.strip()
    effort = patch.effort.strip()
    if model and not _MODEL_SHAPE.match(model):
        raise HTTPException(status_code=400, detail=f"invalid model {model!r}")
    if effort not in _VALID_EFFORTS:
        raise HTTPException(
            status_code=400,
            detail=f"invalid effort {effort!r}: expected one of "
                   + ", ".join(repr(v) for v in _VALID_EFFORTS))
    backend = patch.backend.strip()
    if backend and backend not in agent_roots.BACKENDS:
        raise HTTPException(status_code=400,
                            detail=f"invalid backend {backend!r}")
    if backend:
        # THE SESSION'S OWNER, not the record alone (invariant 8): a session
        # that predates the field has no record, and its transcript root is
        # what says whose it is. No evidence at all is a session nothing has
        # started, which may still be recorded.
        held = schedule.session_owner(session_id)
        if held and held != backend:
            raise HTTPException(
                status_code=400,
                detail=f"this conversation runs on {held}; its agent cannot change")
    if model:
        # A model another agent offers would be recorded and only fail on the
        # next spawn (`registry.foreign_model_error`); the agent is the one
        # named here, else the session's owner, else Claude (a blank record).
        from fused_render.agent_backends import registry  # noqa: PLC0415
        foreign = registry.foreign_model_error(
            backend or schedule.session_owner(session_id) or registry.DEFAULT,
            model)
        if foreign is not None:
            raise HTTPException(status_code=400, detail=foreign["error"])
    permission = patch.permission.strip()
    if permission and permission not in _VALID_PERMISSIONS:
        raise HTTPException(
            status_code=400,
            detail=f"invalid permission {permission!r}: expected one of "
                   + ", ".join(repr(v) for v in _VALID_PERMISSIONS))
    if not (model or effort or backend or permission):
        raise HTTPException(
            status_code=400,
            detail="nothing to record (send model, effort, backend or permission)")
    record = tasks_store.record_settings(session_id, model, effort,
                                         backend=backend, permission=permission)
    # THE ROW CARRIES THIS PAIR (`_row_settings`), so the other windows have to
    # be told — the same ring `POST /api/tasks/read` makes for the same reason.
    # A session that is not a task is a key nobody is watching, and the notify
    # costs that case nothing.
    tasks_watch.notify({session_id})
    return {"ok": True,
            "model": str(record.get("model") or ""),
            "effort": str(record.get("effort") or ""),
            "backend": str(record.get("backend") or ""),
            "permission": str(record.get("permission") or "")}


# ------------------------------------------------------------------ archiving
# Archiving is the only filing decision a person makes about a task, and it is
# ONE gesture with two halves — which is why it is a verb here and not a triage
# write from the client:
#
#   * the SESSION is filed (triage.json `archived`, the same record the Inbox
#     writes and reads), so the transcript keeps its place and its notes;
#   * the WORK IS CALLED OFF. A task with a run booked for tomorrow that is
#     "archived" but still fires is not archived at all — it is a card that
#     re-appears in Upcoming on its own, which is the one thing filing something
#     away must never do. So every pending message is cancelled, and so is every
#     recurring RULE behind one, because a rule that keeps materialising
#     occurrences is a rule that keeps un-archiving the task.
#
# A RUN THAT IS HAPPENING IS ENDED, since the Workspace work (`task_teardown`):
# archiving the task stops its live session and every process that session
# started, and removes its clean, pushed worktrees (the report rides on the
# answer so the client can say what went). The client asks before it files a
# task that is still running, and Undo only un-files — it does not restart what
# was stopped. `sending` is still not cancellable by `schedule.cancel` (the
# helper is away and the turn may have started), but the stop below reaches the
# run itself, and anything that still settles late lands in Archive by itself
# (`_message_archived`). The one caller that must NOT tear down is the desk's
# remove-app door (`current_apps._archive_folder`): it files, nothing more.
#
# Deleting exists now (Akshil, 2026-08-19) and D306 still holds, because the
# two were never actually in tension: what the user asks to delete is the ROW —
# the task's place on the List, the Board, the calendar and the sidebar — and
# what D306 protects is the TRANSCRIPT. So delete is archive's first half
# (cancel the pending work, rules included) plus a TOMBSTONE in tasks_store
# where archive writes a triage record; the transcript stays on disk, reachable
# through Claude Code itself, and new activity in the conversation revives the
# row (`_deleted`) rather than running behind a hidden task. A task that never
# ran disappears the moment its work is cancelled anyway — `_is_task`'s rule,
# older than either verb — and the tombstone is what extends that to tasks
# that HAVE a session to keep.


class ArchivePatch(BaseModel):
    key: str
    # False files the task away and leaves its session and worktree alone —
    # the folder archive's way (`current_apps._archive_folder`), which the
    # right rail's "Archive all tasks" shares (owner, 2026-12-10: consistent
    # with the left rail canvas menu). The ⋮'s single archive keeps the
    # teardown.
    teardown: bool = True


@router.post("/api/tasks/archive")
def api_task_archive(patch: ArchivePatch,
        x_fused: str | None = Header(default=None)):
    """File one task away: cancel its pending work, archive its session.

    Answers what it actually did — how many messages were called off, and
    whether the task was filed — rather than a bare ok, because the two
    halves can legitimately come apart (a never-ran task with no session has
    only the first and vanishes with it; a pure-chat task has only the second;
    a session-less task whose send BROKE is filed by key, `archive_task`) and
    the client's note line is the place a person finds out which.
    """
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    key = patch.key.strip()
    if not key:
        raise HTTPException(status_code=400, detail="missing task key")
    task = _collect().get(key)
    if task is None:
        raise HTTPException(status_code=404, detail=f"no task with key {key!r}")
    cancelled, filed, stopped = archive_task(task, _parked_runs(),
                                             teardown=patch.teardown)
    # THE UNSENT TEXT IS NOT TOUCHED (Akshil, 2026-09-15; design.md, PR C:
    # "Archive/unarchive touch NO drafts").
    #
    # This route used to `delete_chat` the session's draft, on the reading that
    # filing a task away says you are not coming back. That reading belongs to
    # DELETE, not to archive: archive is the reversible verb — its whole
    # affordance is the Unarchive button beside it — and a reversible gesture
    # that destroys text is a gesture nobody can undo. An archived task's drafts
    # (the chat's and any form bound to it) simply hide with the row and are
    # there again the moment it comes back, which is what every OTHER fact about
    # an archived task already does. Delete and erase, which are the verbs that
    # mean it, drop both halves — see `api_task_delete` and `api_task_erase`.
    tasks_watch.notify({key})
    # `stopped` is the one thing the row cannot say for itself yet: a parked
    # run that would not go leaves the row reading `needs_attention` with the
    # filing kept underneath, and the card is how the reader finds out.
    return {"ok": True, "key": key, "cancelled": cancelled, "filed": filed,
            "stopped": stopped, "teardown": task.get("teardown") or {}}


def _filed_on_disk(key: str) -> bool:
    """Is this task key filed away, read off the filing records themselves?

    The favourites route's under-the-lock check (`force_closed`), so it must
    NEVER build a row: `_task_rows`/`_collect` wait on `_BUILD_LOCK`, which
    the warm build holds while it auto-files a missing-folder task — and that
    filing (`archive_task`) waits on the favourites lock (deadlock,
    CodeRabbit PR #2100). Same split `_row` reads: a session-less task (its
    key `pending:`-prefixed) is filed on its KEY (`ARCHIVED_FILE`), any other
    on its session's triage record — its key IS the session id.

    The revival rule (`_revived`) is not asked: a filing the thread has since
    overtaken reads as filed until the next build drops it, which only ever
    costs an open card, never a star."""
    if key.startswith(tasks_store.PENDING_PREFIX):
        return tasks_store.archived_at(tasks_store.archived_state(), key) > 0
    return _archive_record(key, sessions._load_state("triage.json")) is not None


class FavouritePatch(BaseModel):
    key: str
    # True = star, False = unstar, omitted = leave the star alone and set only
    # `open` (a no-op on a task that is not starred).
    on: bool | None = None
    open: bool | None = None


@router.post("/api/tasks/favourite")
def api_task_favourite(patch: FavouritePatch,
        x_fused: str | None = Header(default=None)):
    """Star or unstar one task — the rail preview card's star.

    `on` is the state asked for, not a toggle, so a double click or a second
    window cannot invert it. `open` says whether the favourite's card is the
    expanded one. An explicit `open: true` opens it and closes every other,
    which is why the watcher is told about EVERY key whose record flipped and
    not only the one named; a star with `open` omitted opens its card too
    (`tasks_store.set_favourite`). With `on` omitted only `open` moves, and
    only on a starred key, so a stale window can never re-star.

    THE CLIENT NO LONGER DRIVES `open` (2026-11-04): which favourite's card
    is open is per browser window now (frontend platform/lib/last-chat
    `useFavOpen`), so the shell sends the star alone and never reads
    `starred_open` back. The `open` handling and the record stay for older
    clients; the one-open-at-a-time rule is the window's now.

    Only a STARTED chat can be starred (a session-less row rekeys on dispatch,
    see `tasks_store.FAVOURITES_FILE`). An ARCHIVED task keeps or gets its
    star but never an open card: a star on one is recorded closed, and an
    open-only write on one is a 409, and one on a starred orphan (its row
    erased) a 404. Unstarring and closing touch the store alone — no task
    build — so they never 404 and an orphan record can still be dropped.
    Answers the record as it now stands.
    """
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    key = patch.key.strip()
    if not key:
        raise HTTPException(status_code=400, detail="missing task key")
    if patch.on is None and patch.open is None:
        raise HTTPException(status_code=400, detail="nothing to set: give 'on' or 'open'")

    def _archived() -> bool:
        return _filed_on_disk(key)

    # Asked by the store under the favourites lock (`set_favourite`), not
    # read here: an archive filed between this route's checks and the write
    # would otherwise leave an archived task with an open card.
    force_closed = None
    if patch.on is True:
        task = _collect().get(key)
        if task is None:
            raise HTTPException(status_code=404, detail=f"no task with key {key!r}")
        # STARTED = a transcript on disk (`path`), not a session name alone:
        # a scheduled message that names a session it has not begun is a
        # session-keyed row with nothing to show in a card.
        if not (task.get("session_id") and task.get("path")):
            raise HTTPException(status_code=400,
                                detail="only a started chat can be a favourite")
        # Handed in as the check itself, so the store records the star
        # closed under its own lock whatever `open` asked.
        force_closed = _archived
    elif patch.on is None and patch.open:
        # Cheap first: an open-only write on a key that is not starred is a
        # no-op in the store, so it needs no task build to answer.
        starred, _open = tasks_store.favourite_of(
            tasks_store.favourites_state(), key)
        if not starred:
            return {"ok": True, "key": key, "starred": False, "open": False}
        # A starred ORPHAN (its row erased) has no card to open — and
        # opening it would close the real open favourite: a 404.
        row = _task_rows(only=frozenset({key}))
        if not row:
            raise HTTPException(status_code=404, detail=f"no task with key {key!r}")
        # An archived favourite keeps its star but never an open card
        # (`archive_task`); an open-only write must not put one back — nor
        # one filed after this check (`force_closed`, under the lock).
        if row[0].get("status") == "archived":
            raise HTTPException(status_code=409,
                                detail="an archived favourite has no open card")
        force_closed = _archived
    # A STAR GIVES THE ICON BACK (owner, 2026-11-16): a task whose icon was
    # removed (`icon: "off"`) follows the star again once it BECOMES starred.
    # Only on that flip, read before the write: a second `on: true` from a
    # stale window onto a task already starred must not undo a Remove made
    # since. AN UNSTAR KEEPS THE FACE (owner, 2026-11-25): a task that STOPS
    # being starred keeps the icon the star gave it (`tasks_store.keep_icon`);
    # the picker's Remove is how a face goes.
    was_starred = tasks_store.favourite_of(tasks_store.favourites_state(), key)[0]
    newly_starred = patch.on is True and not was_starred
    newly_unstarred = patch.on is False and was_starred
    # `on=False` (unstar) and `on=None, open=False` (close) only ever remove
    # or close a record: the store alone answers them.
    result = tasks_store.set_favourite(key, patch.on, patch.open,
                                       force_closed=force_closed or False)
    if newly_starred and result["starred"]:
        try:
            tasks_store.clear_icon_off(key)
        except OSError:
            # The star stands; the icon simply stays removed until the next
            # star — not worth failing the star over.
            logger.warning("favourite: could not give %s its icon back", key)
    if newly_unstarred and not result["starred"]:
        try:
            tasks_store.keep_icon(key)
        except OSError:
            logger.warning("favourite: could not keep %s its icon", key)
    # After both writes, so the repaint the watcher triggers sees the icon too.
    tasks_watch.notify(set(result["changed"]) | {key})
    return {"ok": True, "key": key, "starred": result["starred"],
            "open": result["open"]}


class WorktreeRemovePatch(BaseModel):
    key: str
    paths: list[str] | None = None


@router.post("/api/tasks/worktrees/remove")
def api_task_worktrees_remove(patch: WorktreeRemovePatch,
        x_fused: str | None = Header(default=None)):
    """"Remove anyway": delete the worktrees archive KEPT, discarding their
    changes. Only worktrees this task's transcript recorded are reachable, so the
    body cannot name an arbitrary folder; `paths` narrows it to some of them."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    key = patch.key.strip()
    task = _collect().get(key) if key else None
    if task is None:
        raise HTTPException(status_code=404, detail=f"no task with key {key!r}")
    report = _teardown_task(task, force=True, paths=patch.paths)
    return {"ok": True, "key": key, "removed": report["removed"],
            "kept": report["kept"], "gone": report["gone"]}


class RenamePatch(BaseModel):
    key: str
    # Typed `Any` so a non-string reaches the handler as a 400 of ours, not a
    # pydantic 422 the client has no wording for.
    title: Any = ""


@router.post("/api/tasks/rename")
def api_task_rename(patch: RenamePatch,
        x_fused: str | None = Header(default=None)):
    """Give one started task a title of the user's own, or take it back.

    The title is stored on the session's settings record (`custom_title`) and
    wins every title mode (`_title`); an empty one deletes it and the automatic
    title returns. Only the first line is kept, capped at 200 characters, the
    same cap the listing applies. A task with no session yet (a `pending:`
    message, a draft, a new chat) has nothing to key the title on and is
    refused. Answers with the title as stored ("" when cleared)."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    if not isinstance(patch.title, str):
        raise HTTPException(status_code=400, detail="title must be a string")
    key = patch.key.strip()
    if not key:
        raise HTTPException(status_code=400, detail="missing task key")
    task = _collect().get(key)
    if task is None:
        raise HTTPException(status_code=404, detail=f"no task with key {key!r}")
    session_id = task["session_id"]
    if (key.startswith((tasks_store.PENDING_PREFIX, "draft:",
                        drafts.NEW_CHAT_PREFIX)) or not session_id):
        return _error("only a started task can be renamed")
    text = patch.title.strip()
    first = text.splitlines()[0].strip() if text else ""
    stored = tasks_store.record_title(session_id, first[:200])
    tasks_watch.notify({key})
    return {"ok": True, "title": stored}


def _icon_faces() -> dict[str, tuple[int, bool]]:
    """`{key: (slot, picked)}` for every task that WEARS a face — owner,
    2026-11-16: the icon and the star are two things (`tasks_store.worn_icons`
    holds the rule: picked by hand, or starred and not removed by hand).
    Every other row carries no face and draws the ring. {} when the state dir
    cannot be read.

    NOT gated on the favourites switch here: a listing is cached until a task
    changes, and a preference flip changes none — the shell reads that
    switch live instead (ScheduleTaskViews `StatusIcon`), and `picked` is
    what it needs to know to keep a hand-picked face with the switch off."""
    try:
        state = tasks_store.favourites_state()
        # Starred by the row's own reading (`favourite_of`): a record that is
        # not a dict reads as not starred there, so it wears no star's face.
        starred = {key for key in state if tasks_store.favourite_of(state, key)[0]}
        return tasks_store.worn_icons(starred)
    except OSError:
        return {}


def _icon_face(icons: dict[str, tuple[int, bool]] | None, key: str) -> dict:
    """The two row fields for one key, out of `_icon_faces()`: `icon_slot`
    (None: the ring) and `icon_picked`."""
    slot, picked = (icons or {}).get(key) or (None, False)
    return {"icon_slot": slot, "icon_picked": picked}


class IconPatch(BaseModel):
    key: str
    # The slot picked (0..ICON_COUNT-1), or None: Remove — the ring again.
    slot: int | None = None


@router.post("/api/tasks/icon")
def api_task_icon(patch: IconPatch, x_fused: str | None = Header(default=None)):
    """Give one task the FACE THE USER PICKED, or take its face away
    (task icons; owner, 2026-11-11: "instead of giving a random
    one, we let user pick"; 2026-11-16: the icon is not the star's). Pressing
    the status ring or icon of ANY task opens a picker over the whole set;
    the choice is stamped on the task's number record
    (`tasks_store.set_icon`), so it never changes again by itself, and the
    task wears it starred or not. `slot` null is the picker's Remove: the
    ring again, starred or not, until a star gives the icon back.

    Any numbered task can hold one; one without a number yet is refused with
    a 409 the shell swallows (there is nothing to stamp it on — the press
    goes quiet and works a listing later). Answers what the task wears now:
    `icon_slot` null after a Remove, and `icon_picked`."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    key = patch.key.strip()
    if not key:
        raise HTTPException(status_code=400, detail="missing task key")
    slot = patch.slot
    if slot is not None and not 0 <= slot < tasks_store.ICON_COUNT:
        raise HTTPException(status_code=400, detail="no such icon")
    try:
        worn = tasks_store.set_icon(key, slot)
    except OSError:
        return _error("the task store is not writable right now")
    if worn is None:
        return _error("this task has no number yet; try again in a moment",
                      status=409)
    tasks_watch.notify({key})
    return {"ok": True, "icon_slot": worn["icon_slot"],
            "icon_picked": worn["picked"]}


def archive_task(task: dict, parked: dict, *,
                 teardown: bool = True) -> tuple[int, bool, bool]:
    """The archive gesture on one collected task: how many messages were
    called off, whether the task was filed (its session's triage record, or
    for a session-less task that outlives the cancel, its KEY — see below),
    and whether a run parked on a card was stopped on the way. Shared with
    the Current apps router
    (server/routers/current_apps.py), where removing an app archives every
    task under it — `parked` is the caller's one `_parked_runs()` scan, so an
    archive-all pays for the walk once.

    A RUN PARKED ON A CARD IS STOPPED FIRST (Akshil, 2026-10-19: "even if the
    task is in needs attention i should be able to archive it"). Filing does
    not stop a run (`_status`, rule 0 over rule 2), so without this the row
    would wear `needs_attention` for as long as the card waited — which is for
    ever — and the archive would look like it did nothing. The parked run is
    the one in-flight state that never ends on its own, and "put this away" is
    an answer to its question: the card is denied, the tree ended
    (`_stop_parked_run`, as delete does), and the filing lands on a run that
    is over. Best-effort: a process that would not go leaves the row where it
    was, honestly, and the filing is kept for when the run ends.

    THE PENDING WORK IS CALLED OFF BEFORE THE STOP (CodeRabbit, PR #1752):
    the stop can wait up to `_STOP_PARKED_WAIT_S`, and a due entry the
    scheduler claims inside that window has left PENDING by the time the
    cancel loops reach it — it would run after the filing and `_revived`
    would drop the record. Cancel first, stop second, file last.

    TEARDOWN COMES AFTER THE FILING (Workspace scope, unit 3): the live session
    and what it started are ended and its clean, pushed worktrees removed
    (`_teardown_task`), the report left on `task["teardown"]` for the caller that
    has somewhere to show it. A failure there costs the report, never the
    filing. `teardown=False` is the listing's auto-file of missing-folder rows,
    which by its own guard has no live run and no folder to hold a worktree."""
    cancelled = 0
    # Decided BEFORE the cancel, off the states as collected: will this task
    # still be a row once its pending work is called off? `_is_task` drops a
    # session-less task whose every entry never ran, and a PENDING entry is
    # about to be cancelled into exactly that — so a row made only of those
    # vanishes on its own and needs no filing (and a key record for it would
    # be an orphan from birth). What survives is an entry that SENT or BROKE,
    # which is the shape the key filing exists for.
    survives = bool(task["session_id"]) or any(
        _entry_state(e) not in _NEVER_RAN and e.get("state") != schedule.PENDING
        for e in task["entries"])
    # The rules FIRST: cancelling a template also cancels the occurrence it has
    # already materialised, so doing it the other way round would cancel one
    # occurrence and let the rule mint the next.
    for template_id in _rules_behind(task["entries"]):
        if schedule.cancel(template_id) is not None:
            cancelled += 1
    for entry in task["entries"]:
        if str(entry.get("state") or "") != schedule.PENDING:
            continue
        entry_id = str(entry.get("id") or "")
        if entry_id and schedule.cancel(entry_id) is not None:
            cancelled += 1

    # The run's process tree, read BEFORE the parked stop ends the agent: its
    # children are unreachable from it afterwards (`task_teardown.snapshot_session`).
    pre_tree = _snapshot_tree(task) if teardown else []
    stopped = _stop_parked_run(task, parked)
    session_id = task["session_id"]
    if session_id:
        sessions.write_triage(session_id, _FILED)
    elif survives:
        # NO SESSION, SO THE FILING GOES ON THE KEY (`tasks_store.ARCHIVED_FILE`;
        # Akshil, 2026-10-22: failed Copilot tasks "appear as red tasks in the
        # list, they cannot open it, they cannot archive it"). A send whose
        # spawn failed is an `error` entry under `pending:<id>` — not PENDING,
        # so nothing above cancelled it, and with no session nothing filed it:
        # the route answered `filed: False` and the row stayed red for ever.
        # Delete already worked on these rows because its tombstone is keyed
        # by task key; archive now is too. `_row` reads it back, `_revived`
        # drops it if the task ever runs, and Unarchive clears it.
        tasks_store.mark_archived(task["key"])
        task["key_filed_at"] = time.time()
    # A filed favourite keeps its star but not its open card: the rail draws
    # no ring for an archived chat, so a card open on it would stand on
    # nothing. Here, not in the route, so a folder removal or the
    # missing-folder pass files it the same way — and never in the way of
    # the filing itself: a refused write costs the card, not the archive.
    try:
        tasks_store.set_favourite(task["key"], None, False)
    except OSError as e:
        logger.warning("archive: could not close the favourite card for %s: %s",
                       task["key"], e)
    if teardown:
        task["teardown"] = _teardown_task(task, pre_tree=pre_tree)
    return cancelled, survives, stopped


def _adopted(task: dict) -> bool:
    """Is this task's record still one another derivation wrote (D1610,
    `tasks_index._adopt`)? A LISTING MAY BE DRAWN FROM AN ADOPTED FACT; A
    WRITE WAITS FOR ITS OWN. The first listing after a re-stamp is built from
    the last index so the page has rows at once, and for the half minute
    until `_reindex` reaches a transcript nothing lasting is decided off it:
    the task is not filed for a gone folder, its comeback is not called off,
    its archive record is not cleared, its PRs are not stored, no title job
    is queued for it, Retry now and teardown read it again first. Each of
    those happens on the first build after.

    NOT gated, because an adopted record cannot reach them: a task NUMBER,
    the desk's first sight of a task and the day-one read baseline are all
    written the first time a transcript is ever listed, and a transcript
    with a row in an older index was listed by the build that wrote it."""
    path = task.get("path")
    return bool(path) and tasks_index.is_provisional(path)


def _recorded_worktrees(task: dict, own: bool = False) -> list[str]:
    """The worktrees this task's own transcript says it made (`_note_worktrees`).

    `own` IS THE LIST THAT IS ABOUT TO BE REMOVED, and it is read again while
    the record is an adopted one (D1610): a record another derivation wrote
    (`tasks_index._adopt`) is good enough to list a row from but not to
    delete a folder on. Until `_reindex` has reached the transcript it is
    read here, from byte zero, and an unreadable one names nothing. Every
    other reader — the holds chip, the in-use check over every OTHER task —
    takes the record as it stands: those only show or protect, and reading
    each adopted transcript again for them would be the whole cold read, on
    a request thread, per call."""
    path = task.get("path")
    if not path:
        return []
    record = _rescan(path) if own and _adopted(task) else _scan(path)
    return list((record or {}).get("worktrees") or [])


def _snapshot_tree(task: dict) -> list[int]:
    """`task_teardown.snapshot_session` for this task's session; [] on any miss."""
    from fused_render.server import task_teardown  # noqa: PLC0415
    try:
        agent = _agent_module()
        session_id = str(task.get("session_id") or "")
        if agent is None or not session_id:
            return []
        return task_teardown.snapshot_session(
            session_id, agent, project_queue.scan_runs(agent))
    except Exception:  # noqa: BLE001 — a missing snapshot is a missed sweep
        logger.debug("teardown: snapshot failed for %s", task.get("key"),
                     exc_info=True)
        return []


def _worktrees_in_use(task: dict) -> set[str]:
    """Recorded worktrees of `task` that something else still needs: another task
    that is not archived also records it, or a live run works inside it."""
    mine = {os.path.realpath(p) for p in _recorded_worktrees(task, own=True)}
    if not mine:
        return set()
    busy: set[str] = set()
    try:
        triage = sessions._load_state("triage.json")
        key_filed = tasks_store.archived_state()
        for other in _collect().values():
            if other.get("key") == task.get("key") or not other.get("path"):
                continue
            sid = str(other.get("session_id") or "")
            if (triage.get(sid) or {}).get("status") == _FILED \
                    or str(other.get("key")) in key_filed:
                continue
            busy |= mine & {os.path.realpath(p) for p in _recorded_worktrees(other)}
        agent = _agent_module()
        if agent is not None:
            for run in project_queue.scan_runs(agent):
                if not project_queue.run_alive(agent, str(run.get("run_dir") or "")):
                    continue
                meta = run.get("meta") or {}
                for where in (meta.get("cwd"), meta.get("file")):
                    if not where:
                        continue
                    real = os.path.realpath(str(where))
                    busy |= {w for w in mine
                             if real == w or real.startswith(w + os.sep)}
    except Exception:  # noqa: BLE001 — see `_teardown_task`
        logger.debug("teardown: in-use check failed", exc_info=True)
    return busy


def _teardown_task(task: dict, *, force: bool = False,
                   paths: list[str] | None = None,
                   pre_tree: list[int] | None = None) -> dict:
    """Archive's second half (`task_teardown`): end the session's live run and
    its stray children, then remove each recorded worktree that is clean and
    pushed. `{"stopped", "killed", "removed", "kept", "gone"}`; `force` removes
    the kept ones too, limited to `paths` when given — and ALWAYS limited to the
    worktrees the transcript recorded. Never raises."""
    from fused_render.server import task_teardown  # noqa: PLC0415
    out: dict = {"stopped": 0, "killed": [], "removed": [], "kept": [], "gone": []}
    try:
        if not force:
            agent = _agent_module()
            session_id = str(task.get("session_id") or "")
            if agent is not None and session_id:
                out.update(task_teardown.stop_session(
                    session_id, agent, project_queue.scan_runs(agent),
                    pre_tree=pre_tree or ()))
        recorded = _recorded_worktrees(task, own=True)
        if paths is not None:
            recorded = [p for p in recorded if p in set(paths)]
        out.update(task_teardown.teardown_worktrees(
            recorded, force=force, in_use=_worktrees_in_use(task)))
    except Exception:  # noqa: BLE001 — the filing already happened
        logger.warning("teardown: failed for %s", task.get("key"), exc_info=True)
    return out


class UnarchivePatch(BaseModel):
    key: str


@router.post("/api/tasks/unarchive")
def api_task_unarchive(patch: UnarchivePatch,
        x_fused: str | None = Header(default=None)):
    """Take the filing back: drop the archive record, nothing else.

    THE MOVE HAS ONE MEANING AND NO DESTINATION. Dragging a card out of the
    Archive lane does not say which lane it should land in — the user drops it
    somewhere because that is how a card leaves a lane, and where it goes is
    DERIVED (`_status`) exactly as it is for every other task on the board. So
    this verb takes a key and no status, and the lane the user happened to drop
    on is not sent, not read and not honoured. `status` in the answer is where
    the task actually landed, which is the one thing the client cannot work out
    for itself before its next poll — and it may well not be the lane under the
    cursor. That is correct: the board shows what the work is doing.

    ONE HALF, unlike archiving's two. Archiving cancels the pending work AND
    files the session; this only un-files. The cancelled runs stay cancelled —
    a booked run that came back to life because somebody unarchived a card
    would be a message firing that nobody asked for twice, and "put this back
    on the board" is not consent to send it. Ask for the run again (or say
    something in the conversation) if that is what is wanted.

    NO RUN IS EVER STARTED HERE, which is why the drop onto In Progress is this
    same call and not a run: In Progress is Claude's output, never a verdict a
    reader hands down, so a card dropped there simply comes back and lands
    wherever its thread puts it — Done, Failed or In Progress if a turn really
    is live.

    `clear_triage` keeps the rest of the record — a note, a tag, a read mark on
    that session is somebody else's data and outlives the status the Board put
    on it. Same function the revival rule calls (`_revived`), so the gesture and
    the automatic way out of Archive drop the filing identically.
    """
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    key = patch.key.strip()
    if not key:
        raise HTTPException(status_code=400, detail="missing task key")
    task = _collect().get(key)
    if task is None:
        raise HTTPException(status_code=404, detail=f"no task with key {key!r}")

    session_id = task["session_id"]
    unfiled = bool(session_id) and sessions.clear_triage(session_id)
    if not session_id:
        # The key-keyed filing a session-less task carries (`archive_task`),
        # and the stash `_collect` read off it, so the row built below reads
        # the lane it will derive into rather than Archive once more.
        unfiled = tasks_store.clear_archived(key)
        task["key_filed_at"] = 0.0
    # Where it landed, read the same way the listing reads it — one row built
    # from the same helpers, AFTER the filing is gone, so the answer is the lane
    # the very next poll will draw rather than a guess about it.
    _place(task)
    # No `settings=` here: this single-row answer carries no pills, so the
    # per-session record is not read for it. A caller that starts drawing
    # model/effort off this row must pass `tasks_store.settings_state()` like
    # the listing does, or the pair comes back from the entry alone.
    row = _row(task, "", sessions._load_state("triage.json"),
               tasks_store.read_state(), time.time(),
               schedule.busy_sessions(schedule.list_entries()), [])
    tasks_watch.notify({key})
    return {"ok": True, "key": key, "unfiled": unfiled,
            "status": row["status"]}


# ------------------------------------------- the queue's half of delete/erase
# Two verbs that end a task, and the project queue has to hear both of them
# (`project_queue`, flag `project_queue_enabled`). The manager is the only
# place a held card decision and a folder's line live, and neither is reachable
# from the scheduler's store — so a delete that only cancelled entries left the
# task standing in its folder's line with an answer waiting to be delivered,
# and the delivery brought the row back (`_deleted` reads the transcript's
# mtime against the tombstone). See `queue_manager.remove`, and
# `schedule._queue_forget` for the other verb — cancelling ONE MESSAGE is
# `forget_entry`, never this.


def _queue_holds_live(key: str) -> bool:
    """Would deleting this task pull the rug out from under a live run?

    `queue_manager.holds_live`: the key owns a folder, is parked on a card, or
    has a decision held for it, and the status sync says the process is still
    there. False with the flag off, and best-effort — an index that cannot be
    read must not make a task undeletable."""
    if not project_queue.enabled():
        return False
    try:
        return bool(queue_manager.get().holds_live(key))
    except Exception:  # noqa: BLE001 — an unreadable index refuses nothing
        logger.debug("queue: could not ask whether %s is live", key,
                     exc_info=True)
        return False


#: How long delete/erase wait for a parked run's process to be gone after the
#: kill before taking the row. SIGTERM lands in milliseconds; past this the
#: door reports the run still live and refuses, as it always did.
_STOP_PARKED_WAIT_S = 2.0
_STOP_PARKED_STEP_S = 0.05


def _stop_parked_run(task: dict, parked: dict) -> bool:
    """Delete's and erase's road through a run parked on a permission card
    (Akshil, 2026-10-19: "even if the task is in needs attention i should be
    able to archive it, delete it").

    A `needs_attention` row is a live process waiting on a card nobody has
    answered — the one kind of in-flight that never ends on its own — so a door
    that answered "stop the run first" was sending the reader off to do the
    thing deleting already means. The door does it instead, and the delete
    goes ahead. True when the run is PROVEN gone, and the caller skips the
    running guards on that word: a row rebuilt a moment after the kill can
    still read `in_progress` off the spent entry, and the queue's index catches
    up on its next reconcile.

    EXACTLY THE RUN THE SCAN PROVED PARKED. `_parked_runs` records the run id
    beside the card, and that id is what gets ended — not a fresh `_live_run`
    lookup, which could answer a different run (an older one past the scan
    window, or a cwd-less task's miss). And the card is READ AGAIN right before
    the kill: one answered between the scan and now means the turn has resumed
    streaming, which is the turn "streaming is still refused" protects — so
    nothing is sent and False comes back, and the guards refuse as they would
    have. (A card the queue is HOLDING an answer for still reads unanswered on
    disk; that run was never in `parked`, so it never reaches here.)

    THE CARD IS DENIED BEFORE THE KILL IS PROVEN. `_cancel` answers every open
    card "cancelled" and then signals; a process that then outlives the wait
    has lost its card and keeps its row. Accepted: the alternative is a kill
    that leaves a subprocess holding the card open for its full timeout, and
    the reader asked for this task to go.

    THE WHOLE TREE, NOT AN INTERRUPT. `_cancel`'s default road asks a live host
    to `interrupt` and, when the CLI answers, leaves host and CLI alive for the
    next send — right for the Stop button, wrong here: the next thing that
    happens to this session is its tombstone or the removal of its transcript.
    `interrupt_first=False` is `_send`'s respawn road: deny the card, kill the
    process group. And the kill is WAITED ON (`_alive` off the pid file, up to
    `_STOP_PARKED_WAIT_S`): a True that raced the signal would erase a file a
    dying CLI could still flush a row into.

    ONLY A PARKED RUN. False, and nothing touched, when the session is not in
    `parked` (the caller's `_parked_runs()` — the same scan its row was built
    with, so the word it refused on and the run it stops agree); False, with
    the kill sent, when the process would not go — the 409 that follows is
    then the truth.
    """
    session_id = str(task.get("session_id") or "")
    if not session_id:
        return False
    run_id = str((parked.get(session_id) or {}).get("run_id") or "")
    if not run_id:
        return False
    agent = _agent_module()
    if agent is None:
        return False
    run_dir = os.path.join(str(agent.RUNS), run_id)
    try:
        if not any(not p.get("decision") for p in agent._permissions(run_dir)):
            return False
        agent._cancel(run_id, interrupt_first=False)
        deadline = time.monotonic() + _STOP_PARKED_WAIT_S
        while agent._alive(run_dir):
            if time.monotonic() >= deadline:
                logger.warning("delete: the run parked under %s (%s) is still "
                               "alive after the kill", session_id, run_id)
                return False
            time.sleep(_STOP_PARKED_STEP_S)
    except Exception:  # noqa: BLE001 — a stop that failed leaves the guards on
        logger.warning("delete: could not stop the run parked under %s",
                       session_id, exc_info=True)
        return False
    return True


def _queue_drop_task(key: str) -> None:
    """Take the task out of the queue for good — every line, every blocked
    list, the held answers, and the folder if it happened to hold one
    (`queue_manager.remove`).

    `schedule.cancel` above has already told the manager about each pending
    ENTRY (`_queue_forget` → `forget_entry`), and that is not enough: an item
    the queue minted itself carries no entry id (`card_answered`,
    `card_cleared`), and a held decision is filed under the task key rather
    than under any message. Only the keyed verb reaches those.

    Best-effort, like every other queue call on a door's road: the row is being
    taken away either way, and `reconcile` is the backstop."""
    if not project_queue.enabled():
        return
    try:
        manager = queue_manager.get()
        manager.remove(key)
        # Deleting the task is the ONE thing that ends a Force start — under
        # every name the force wrote that this door can still reach: the task
        # key (its session) and each of its messages' `pending:` keys. Run ids
        # are not reachable here and stay; they are uuids and match nothing.
        forget = getattr(manager, "forget_forced", None)
        if forget is not None:
            names = [key]
            try:
                names += [tasks_store.pending_key(str(e.get("id") or ""))
                          for e in schedule.list_entries()
                          if str(e.get("session_id") or "") == key
                          or str(e.get("claude_session_id") or "") == key]
            except Exception:  # noqa: BLE001 — best effort, like the rest
                pass
            forget(*names)
    except Exception:  # noqa: BLE001 — a stale line is a pump, not a loss
        logger.debug("queue: could not drop %s from its line", key,
                     exc_info=True)


class DeletePatch(BaseModel):
    key: str


@router.post("/api/tasks/delete")
def api_task_delete(patch: DeletePatch,
        x_fused: str | None = Header(default=None)):
    """Take the row away for good: cancel its pending work, tombstone its key.

    Archive's first half — the rules first, then every pending entry, for the
    reason documented there — and then `tasks_store.mark_deleted` where archive
    writes triage: the tombstone is what `_collect` reads, so the task is
    absent from the listing, the pulse, the calendar and the full thread in one
    decision, exactly the way `_is_task` already drops shells.

    THE RULES, FOUND BY WHERE THEIR NEXT RUN WOULD LAND (bugbot, 2026-08-19,
    twice — once in each direction). Archive's `_rules_behind` reads template
    ids off PENDING occurrences only — right for archive, whose cancelled runs
    must not reach past the task, but blind to a live rule BETWEEN occurrences:
    the materialiser mints lazily, so such a rule has no pending row, survives
    the delete, and its next mint carries a `created` stamp newer than the
    tombstone — the revival rule's front door (`_deleted`). The over-correction
    was as wrong the other way: harvesting `template_id` off every entry
    whatever its state cancelled a `new_task_each_run` SERIES because one of
    its spent runs happened to be the task being deleted — a series whose
    future runs mint into fresh sessions and were never going to touch this
    row. So `_every_rule_behind` asks the one question that matters: would this
    rule's next run land back ON THIS TASK? Those rules die with the row;
    every other rule survives it, and only this task's own pending entries are
    withdrawn.

    REFUSED WHILE THE TASK IS RUNNING (409). A live turn cannot be cancelled
    (`sending` is refused by schedule.cancel, a running job is the registry's
    to stop), so deleting now would hide work that is still happening — a run
    finishing into an invisible task is the exact failure the revival rule
    exists to prevent, and the honest answer is "stop it first". The status
    asked is the same derived row every view paints (`_row`), so this endpoint
    cannot disagree with the pill the user is looking at.

    EXCEPT A RUN PARKED ON A CARD (Akshil, 2026-10-19). A `needs_attention`
    row is a process waiting on a question nobody will answer once the task is
    gone, so "stop it first" was a chore the door can do itself:
    `_stop_parked_run` denies the card and ends the tree the way the Stop
    button does, and the delete proceeds. A streaming turn is still refused.

    AND REFUSED FOR A WORD THE ROW CANNOT SAY (`_queue_holds_live`). With the
    project queue on, a run parked on a card the user has already answered
    reads `queued` — the decision is held until the folder frees, so the run
    is not "parked" any more and not yet running again — and neither status
    word above catches it. The queue is asked directly instead: it is the only
    thing that knows a process is standing behind that key.

    AND THE QUEUE IS TOLD (`_queue_drop_task`). Cancelling the task's entries
    takes its MESSAGES out of the line one at a time; the line item the queue
    minted for itself and the decision it is holding answer to the key alone,
    and a delete that left them behind let a later delivery resume the run and
    bring the row back.

    WHAT IS AND IS NOT ERASED, in the answer as in fact: pending work is
    cancelled (`cancelled` counts it), the row is gone everywhere, and the
    TRANSCRIPT IS NOT TOUCHED (D306) — `erased_transcript` is always False and
    is in the payload so the client never has to guess. The task's number is
    likewise never reallocated (task_ids.json's "max seen plus one" rule), so
    a deleted TASK-007 does not quietly become somebody else's name.
    """
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    key = patch.key.strip()
    if not key:
        raise HTTPException(status_code=400, detail="missing task key")
    task = _collect().get(key)
    if task is None:
        raise HTTPException(status_code=404, detail=f"no task with key {key!r}")

    _place(task)
    # No `settings=` here: this single-row answer carries no pills, so the
    # per-session record is not read for it. A caller that starts drawing
    # model/effort off this row must pass `tasks_store.settings_state()` like
    # the listing does, or the pair comes back from the entry alone.
    # WITH THE PARKED INDEX, which this single-row request used to skip. The
    # scan is what names a run parked on a card, and that is the run this door
    # now stops (Bugbot, PR #1752): a hand-typed chat waiting on a card fails
    # every other running test — no entry, registry `waiting`, transcript gone
    # quiet — and read `done` here, which no guard refused and no stop reached.
    # One walk serves both the word and the stop.
    parked = _parked_runs()
    row = _row(task, "", sessions._load_state("triage.json"),
               tasks_store.read_state(), time.time(),
               schedule.busy_sessions(schedule.list_entries()), [], parked)
    # BOTH RUNNING WORDS: `in_progress` is a turn streaming, `needs_attention`
    # a run parked on a card — a delete that slipped past either would
    # tombstone the row out from under a live process.
    #
    # UNLESS THE RUN IS PARKED ON A CARD, in which case the door stops it itself
    # (`_stop_parked_run`) and both guards below stand down for this request.
    stopped = _stop_parked_run(task, parked)
    if not stopped and row["status"] in ("in_progress", "needs_attention"):
        raise HTTPException(
            status_code=409,
            detail="that task is running — stop the run first, then delete")
    # AND THE THIRD RUNNING WORD, WHICH IS NOT A WORD (PR #1194). A run parked
    # on a card the user has ALREADY answered reads `queued`: the decision is
    # held until the folder frees, so `_parked_runs` deliberately stops calling
    # it parked. Nothing above catches that — this row is built without the
    # parked index or the queue's lines — so the queue is asked directly
    # whether a process is behind this key. A task merely WAITING in a line is
    # not refused: nothing is running, and the delete cancels its place.
    if not stopped and _queue_holds_live(key):
        raise HTTPException(
            status_code=409,
            detail="that task is running — stop the run first, then delete")

    cancelled = 0
    for template_id in _every_rule_behind(key):
        if schedule.cancel(template_id) is not None:
            cancelled += 1
    for entry in task["entries"]:
        if str(entry.get("state") or "") != schedule.PENDING:
            continue
        entry_id = str(entry.get("id") or "")
        if entry_id and schedule.cancel(entry_id) is not None:
            cancelled += 1

    # OUT OF THE QUEUE BEFORE THE TOMBSTONE, so nothing can be handed a folder
    # or a held answer for a row that is on its way out.
    _queue_drop_task(key)
    # The star goes with the row (tasks_store.FAVOURITES_FILE) — BEFORE the
    # tombstone: a refused star write then leaves a row still visible and
    # deletable, not a tombstoned row whose star a revival would restore.
    tasks_store.set_favourite(key, False)
    tasks_store.mark_deleted(key)
    # BOTH HALVES OF THIS SESSION'S UNSENT TEXT GO WITH THE ROW (design.md,
    # PR C). The row is the only place either could ever have been drawn — the
    # composer's own draft as the `✎ Draft` chip, a bound New task form as the
    # same chip off `_bound_chips` — so a draft left behind is bytes nothing can
    # show and nobody can reach. Unlike archive above, this verb is the one that
    # means it.
    #
    # The bound form's row key is announced with the task's: it was never a row
    # of its own, but a page holding a stale one (from before the binding, or
    # from an older build) has to be told to drop it.
    dropped = drafts.delete_bound(task["session_id"])
    drafts.delete_chat(task["session_id"])
    tasks_watch.notify({key} | set(dropped))
    return {"ok": True, "key": key, "cancelled": cancelled,
            "erased_transcript": False}


class ErasePatch(BaseModel):
    key: str


@router.post("/api/tasks/erase")
def api_task_erase(patch: ErasePatch,
        x_fused: str | None = Header(default=None)):
    """Delete the task AND the Claude session behind it — through and through.

    THIS DELIBERATELY GOES FURTHER THAN `/api/tasks/delete`, whose whole promise
    is the opposite one: that verb cancels the work and tombstones the key while
    the TRANSCRIPT IS NOT TOUCHED (D306), so the conversation is still there to
    open and later activity in it revives the row. That is right for the
    Calendar's soft delete and wrong for what the user asked for (Akshil,
    2026-09-07): deleting a task "through and through: deleting the claude
    session itself". Both verbs therefore exist, the softer one unchanged, and
    this one is D307 — the new decision that a task's delete may destroy the
    session, because the user said so about this task, once, in a modal that
    says it cannot be undone.

    THE SAME FIRST HALVES AS DELETE, for the reasons documented there and not
    repeated here: the 409 while a run is in flight (a live turn cannot be
    cancelled, and erasing the transcript under a writing process is worse than
    hiding it) — the queue's reading of that included — then
    `_every_rule_behind` before the task's own pending entries so a rule cannot
    mint one back, and the task out of the queue (`_queue_drop_task`) before
    anything comes off the disk.

    WHAT COMES OFF THE DISK, and why each is plural. `<session_id>.jsonl` is
    globbed across EVERY project dir rather than read off the row's own path,
    because copy-on-resume can leave the same session id under two encoded cwds
    and erasing one of them would leave the conversation readable — and the row
    revivable — from the other. Beside each transcript, the sibling DIRECTORY
    `<session_id>/` holds the subagent sidecars Claude Code writes for that
    session; it is the same conversation and goes with it (`shutil.rmtree`).
    Everything is realpath-checked against PROJECTS_DIR and anything landing
    outside is SKIPPED, not raised on: this is the one endpoint that removes
    trees, so a symlinked project dir must not be able to aim it at ~.

    WHAT COMES OUT OF STATE: the triage record WHOLE (`forget_triage`, not
    `clear_triage` — there is no session left for a note or a tag to be about),
    and the read marks (`tasks_store.forget_session`), and BOTH shapes of this
    session's unsent text — its chat draft and any task draft bound to it
    (`drafts.delete_bound`, 2026-09-15) — with the bound draft's own key
    announced beside this task's, so a page holding a row under it drops it.
    The task's NUMBER is the
    one thing kept: allocation is "max seen plus one" read straight off
    task_ids.json, so the mapping stays as a reservation and a reused TASK-007
    can never point at somebody else's work. See `forget_session`.

    AND THE TOMBSTONE ANYWAY (`mark_deleted`). Nothing should be left to
    revive, but a straggler — a scheduled entry that lands between the cancel
    and the erase, a watcher mid-lap holding the file it just read — must not
    be able to put the row back for a poll. The tombstone costs a few bytes and
    closes that window; the same reasoning delete's docstring gives for it.
    """
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    key = patch.key.strip()
    if not key:
        raise HTTPException(status_code=400, detail="missing task key")
    task = _collect().get(key)
    if task is None:
        raise HTTPException(status_code=404, detail=f"no task with key {key!r}")
    return erase_task(key, task)


def erase_task(key: str, task: dict) -> dict:
    """The erase itself, past the route's own checks: `api_task_erase`'s
    body, shared with the canvas sync, which erases the sessions filed on a
    node's file when the node is deleted (canvases.forget_file_sessions).
    `task` is `_collect()`'s row for `key`. Raises HTTPException 409 for a
    running task and 500 when a file would not go, as the route does."""
    _place(task)
    # No `settings=` here: this single-row answer carries no pills, so the
    # per-session record is not read for it. A caller that starts drawing
    # model/effort off this row must pass `tasks_store.settings_state()` like
    # the listing does, or the pair comes back from the entry alone.
    # With the parked index, for the reason api_task_delete documents: the
    # scan is the only thing that knows a quiet hand-typed chat is parked.
    parked = _parked_runs()
    row = _row(task, "", sessions._load_state("triage.json"),
               tasks_store.read_state(), time.time(),
               schedule.busy_sessions(schedule.list_entries()), [], parked)
    # Both running words, for the reason api_task_delete's guard documents —
    # and one more here: what is refused is not a hidden row but a deleted
    # file, under a process still writing to it. A run PARKED on a card is
    # stopped here first (`_stop_parked_run`, as delete does) and the guards
    # stand down: the kill denies the card and ends the tree before a file goes.
    # (The stop lands before `_erase_session_files` can refuse: a run that was
    # waiting on a question for a task the reader is erasing is not work worth
    # keeping alive through a failed unlink.)
    stopped = _stop_parked_run(task, parked)
    if not stopped and row["status"] in ("in_progress", "needs_attention"):
        raise HTTPException(
            status_code=409,
            detail="that task is running — stop the run first, then delete")
    # The queue's own reading of "running", for the reason api_task_delete's
    # guard documents — and, again, one more here: a held decision delivered
    # into a session whose transcript this endpoint has just removed would be
    # a run resumed onto nothing.
    if not stopped and _queue_holds_live(key):
        raise HTTPException(
            status_code=409,
            detail="that task is running — stop the run first, then delete")

    cancelled = 0
    for template_id in _every_rule_behind(key):
        if schedule.cancel(template_id) is not None:
            cancelled += 1
    for entry in task["entries"]:
        if str(entry.get("state") or "") != schedule.PENDING:
            continue
        entry_id = str(entry.get("id") or "")
        if entry_id and schedule.cancel(entry_id) is not None:
            cancelled += 1

    # BEFORE A SINGLE FILE GOES, and that order is the point: `remove` both
    # drops the held decision and lets go of the folder, so a pump on another
    # thread cannot deliver an answer into this session — resuming the run —
    # in the window between the erase deciding to go ahead and the transcript
    # leaving the disk. An erase that then fails on a file leaves the task
    # listed with its queue place gone, which is the same shape the cancelled
    # work above already has ("the work already cancelled stays cancelled");
    # the other order risks a run writing a transcript back while we delete it.
    _queue_drop_task(key)

    removed, erased, failed, refused = 0, False, 0, 0
    # The draft rows this erase takes away, announced beside the task's own key
    # at the end. Empty for a task with no session and for the ordinary erase
    # with nothing bound to it, which is nearly all of them.
    dropped: list[str] = []
    session_id = task["session_id"]
    if session_id:
        removed, erased, failed, refused = _erase_session_files(session_id, task["path"])
        # A FILE THAT WOULD NOT GO IS NOT A DELETED TASK (bugbot, PR #1049).
        # Nothing about the session is forgotten and the key is NOT tombstoned:
        # the transcript is still on disk, so the row must stay on the page
        # saying so, rather than vanish over a conversation that is still
        # there and come back the next time anything touches it. The work
        # already cancelled stays cancelled — that half did happen.
        # A REFUSAL IS THE SAME ANSWER (review, PR #1049): a candidate that was
        # not ours to remove was not removed, and reporting a delete over it
        # would tombstone a row whose transcript is still there.
        if failed or refused:
            tasks_watch.notify({key})
            left = failed + refused
            raise HTTPException(
                status_code=500,
                detail=(f"could not remove {left} file"
                        f"{'' if left == 1 else 's'} — the task is still listed; "
                        "see the server log"))
        sessions.forget_triage(session_id)
        tasks_store.forget_session(session_id)
        # …and the conversation search's copy of its words (D1608): the
        # index is a second copy of the transcript on disk, so it goes before
        # this answers.
        tasks_search.forget(session_id, task["path"])
        # Nothing about this session survives an erase, and unsent text is
        # emphatically something about it — there is no conversation left for
        # it to be typed into.
        drafts.delete_chat(session_id)
        # A TASK DRAFT BOUND TO IT GOES TOO (Akshil, 2026-09-15; design.md,
        # PR C: "Delete + erase drop BOTH"). It used to be UNBOUND instead —
        # words kept, binding cut, the form coming back as an ordinary
        # `draft:<id>` row in its own folder — on the reading that a form
        # somebody is still filling in outlives the conversation it was aimed
        # at. What that actually produced was half a message addressed to a
        # thread this gesture had just destroyed, reappearing in a lane the
        # reader had cleared, with a Schedule button that could no longer do
        # what it said. Both shapes of "this session's unsent text" now answer
        # to the same two verbs, which is the one thing delete and erase could
        # never previously agree on.
        #
        # AND THOSE ROWS ARE NEWS (bugbot, PR #1126): a page holding one — from
        # before the binding, or from an older build — has to be told to drop
        # it, so the keys the store hands back are announced with the task's.
        dropped = drafts.delete_bound(session_id)

    # The star first, then the tombstone (as `api_task_delete`).
    tasks_store.set_favourite(key, False)
    tasks_store.mark_deleted(key)
    tasks_watch.notify({key} | set(dropped))
    return {"ok": True, "key": key, "cancelled": cancelled,
            "erased_transcript": erased, "removed": removed}


# What a Claude Code session id looks like on disk — a uuid, in practice — and
# the shape the erase glob will accept at all. Not a dot, not `..`, no
# separator: `glob.escape` keeps a name from being a PATTERN, but `..` is not a
# pattern, it is a path, and `PROJECTS_DIR/*/..` is the projects root itself.
_SESSION_ID_SHAPE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")


def _erase_session_files(session_id: str, path: str | None) -> tuple[int, bool, int, int]:
    """Take one session off the disk: (how many things went, did a transcript
    go, how many refused to go, how many were refused as not ours).

    Every copy of `<session_id>.jsonl` under any project dir, the sibling
    `<session_id>/` sidecar dir beside each, and the row's own path when it
    names something the walk did not reach.

    WHAT IS OURS (review, PR #1049): a candidate must resolve to a leaf named
    exactly `<session_id>` or `<session_id>.jsonl` whose parent resolves to one
    of the project dirs — compared by REALPATH of the project dir, so a project
    dir that is itself a symlink out of the tree (somebody's real setup) still
    counts, while a leaf that is a symlink to anywhere else does not. Anything
    else is REFUSED and counted, and a refusal is a failure to the caller: an
    erase that skipped something is not an erase, and must not report one.
    A session id that is not a name (`..`, `.`, a separator) is refused before
    any path is built — `PROJECTS_DIR/*/..` is the projects root itself.

    EVERY BACKEND'S ROOT (D3), with the same realpath rule per root. A
    transcript that went from under the COPILOT root takes Copilot CLI's own
    `~/.copilot/session-state/<session_id>/` with it (D15, owner: yes) — the
    CLI's replay store, which would otherwise keep the conversation resumable
    from a terminal after the app said it was erased. That dir is outside every
    projects root, so it is checked on its own: a leaf named exactly the id
    whose parent resolves to the session-state dir, nothing else.

    A transcript that went from under the CODEX root takes Codex CLI's own
    rollout file(s) with it, for the same reason (docs/CODEX_BACKEND.md D15):
    `codex resume <sid>` replays from `<CODEX_HOME>/sessions/YYYY/MM/DD/
    rollout-<ts>-<sid>.jsonl`, and an archived thread from the same name
    under `archived_sessions/`. Those are FILES named by the id rather than a
    dir named the id, found by `_codex_rollout_files` under the same
    discipline: the id already passed the shape check above, and every hit
    must resolve inside one of the two Codex dirs with a `rollout-*-<sid>.jsonl`
    leaf, or it is not touched.

    A transcript that went from under the GEMINI root takes Gemini CLI's own
    chat file(s) with it (docs/GEMINI_BACKEND.md D15): `gemini --resume <sid>`
    replays from `<gemini home>/tmp/<project>/chats/session-<ts>-<sid[:8]>.jsonl`
    (`.json` for older releases). Found by `_gemini_chat_files` under the same
    discipline — a leaf named by the id's first eight characters whose text
    carries the whole id, resolving inside the dir it was globbed under.

    A transcript from under the OPENCODE root takes NOTHING else with it
    (docs/OPENCODE_BACKEND.md D15): OpenCode's own record is one SQLite
    store shared by every session, and deleting rows from it is not ours.
    Nor does one from under the CURSOR root (docs/CURSOR_BACKEND.md D15):
    Cursor's chat stores under `~/.cursor/chats` are its own.
    """
    if not _SESSION_ID_SHAPE.match(session_id) or session_id in (".", ".."):
        logger.warning("erase: refusing session id %r", session_id)
        return 0, False, 0, 1
    listed_roots = sessions.projects_roots()
    root_reals = {os.path.realpath(r): backend for backend, r in listed_roots}
    names = (session_id, session_id + ".jsonl")
    # realpath(project dir) -> (as listed, the backend of the root it was
    # LISTED under). Tagged while scanning, not recovered from the realpath
    # afterwards: a bucket symlinked out of the Copilot root resolves outside
    # it, and its session-state must still go (D15).
    projects: dict[str, tuple[str, str]] = {}
    for backend, projects_dir in listed_roots:
        try:
            with os.scandir(projects_dir) as it:
                for entry in it:
                    if entry.is_dir():
                        projects[os.path.realpath(entry.path)] = (entry.path, backend)
        except OSError:
            continue
    targets: list[str] = []
    for listed, _backend in projects.values():
        for name in names:
            candidate = os.path.join(listed, name)
            if os.path.lexists(candidate):
                targets.append(candidate)
    if path and os.path.lexists(path):
        targets.append(path)

    # SIDECARS FIRST, TRANSCRIPTS LAST, AND STOP AT THE FIRST REFUSAL (bugbot,
    # PR #1049): the transcript is what makes the row a task at all, so it must
    # be the last thing to go — a sidecar that will not be removed then leaves
    # the transcript in place, the row on the page and a retry possible, instead
    # of a vanished task with orphaned files beside where it was.
    targets.sort(key=lambda t: t.endswith(".jsonl"))
    removed, erased, failed, refused = 0, False, 0, 0
    copilot = False  # did a transcript go from under the Copilot root
    codex = False  # ... or from under the Codex root
    gemini = False  # ... or from under the Gemini root
    seen: set[str] = set()
    for target in targets:
        resolved = os.path.realpath(target)
        if resolved in seen:
            continue
        seen.add(resolved)
        parent = os.path.dirname(resolved)
        if (resolved in root_reals or parent not in projects
                or os.path.basename(resolved) not in names):
            logger.warning("erase: refusing %s — not a session file of %s under %s",
                           resolved, session_id, sorted(root_reals))
            refused += 1
            break
        try:
            if os.path.isdir(resolved):
                shutil.rmtree(resolved)
            elif os.path.exists(resolved):
                os.remove(resolved)
                if resolved.endswith(".jsonl"):
                    erased = True
                    copilot = copilot or projects[parent][1] == "copilot"
                    codex = codex or projects[parent][1] == "codex"
                    gemini = gemini or projects[parent][1] == "gemini"
            else:
                continue
        except OSError:
            logger.warning("erase: could not remove %s", resolved, exc_info=True)
            failed += 1
            break
        removed += 1
    if copilot and not failed and not refused:
        state = os.path.realpath(_copilot_session_state_dir())
        candidate = os.path.realpath(os.path.join(state, session_id))
        if (os.path.dirname(candidate) == state
                and os.path.basename(candidate) == session_id
                and os.path.isdir(candidate)):
            try:
                shutil.rmtree(candidate)
                removed += 1
            except OSError:
                logger.warning("erase: could not remove %s", candidate, exc_info=True)
                failed += 1
    if codex and not failed and not refused:
        # Codex may know the thread by another id (`agent_roots.codex_thread`):
        # never one that is a chat of its own here.
        thread = agent_roots.codex_thread(session_id)
        if thread != session_id and agent_roots.find_transcript(thread):
            thread = session_id
        renamed = [os.path.join(agent_roots.base_dir("codex"), "threads", session_id)] if thread != session_id else []
        for rollout in (_codex_rollout_files(session_id)
                        + (_codex_rollout_files(thread) if renamed else []) + renamed):
            try:
                os.remove(rollout)
                removed += 1
            except OSError:
                logger.warning("erase: could not remove %s", rollout, exc_info=True)
                failed += 1
    if gemini and not failed and not refused:
        for chat in _gemini_chat_files(session_id):
            try:
                os.remove(chat)
                removed += 1
            except OSError:
                logger.warning("erase: could not remove %s", chat, exc_info=True)
                failed += 1
    return removed, erased, failed, refused


def _copilot_session_state_dir() -> str:
    """Copilot CLI's own per-session replay store (`<COPILOT_HOME or
    ~/.copilot>/session-state`), NOT fused's Copilot root — the CLI keeps this
    one, and erase is the only reader. Resolved by `copilot_health.config_dir`,
    the one place that reads the CLI's own `COPILOT_HOME` override, so erase
    looks where the CLI actually wrote. A function so a test can point it at a
    tmp dir."""
    from fused_render import copilot_health

    return os.path.join(copilot_health.config_dir(), "session-state")


def _codex_home() -> str:
    """Codex CLI's own home (`CODEX_HOME`, else `~/.codex`), NOT fused's Codex
    root (`agent_roots.codex_dir()`) — the CLI keeps this one, and erase is
    the only reader. Resolved by `codex_health.config_dir`, the one place that
    reads the CLI's own override, as `_copilot_session_state_dir` resolves
    Copilot's: the host's spawn leaves `CODEX_HOME` exactly as found
    (docs/CODEX_BACKEND.md §3), so erase looks where `codex app-server`
    actually wrote. A function so a test can point it at a tmp dir."""
    from fused_render import codex_health

    return codex_health.config_dir()


def _codex_rollout_files(session_id: str) -> list[str]:
    """Every rollout file Codex keeps for `session_id` — the realpaths, ready
    to remove. `<codex home>/sessions/**/rollout-*-<sid>.jsonl` (the live
    store, dated buckets) and the same under `archived_sessions/` (layout
    assumed, D15 — `**` matches a flat dir too).

    The id is refused unless it is a name (`_SESSION_ID_SHAPE`, not `.`/`..`)
    — `_erase_session_files` checked it already; checked again so this helper
    is safe on its own — and `glob.escape`d so it is never a pattern. A hit is
    kept only when its REALPATH is a regular file inside the realpath of the
    dir it was globbed under and its leaf still reads `rollout-…-<sid>.jsonl`:
    a symlink out of the tree, or one that renames the leaf, is skipped, not
    followed to wherever it points."""
    import glob

    if not _SESSION_ID_SHAPE.match(session_id) or session_id in (".", ".."):
        return []
    home = _codex_home()
    suffix = "-" + session_id + ".jsonl"
    out: list[str] = []
    for sub in ("sessions", "archived_sessions"):
        base = os.path.join(home, sub)
        if not os.path.isdir(base):
            continue
        base_real = os.path.realpath(base)
        pattern = os.path.join(glob.escape(base), "**", "rollout-*" + glob.escape(suffix))
        for hit in glob.glob(pattern, recursive=True):
            resolved = os.path.realpath(hit)
            leaf = os.path.basename(resolved)
            if (is_within(resolved, base_real, strict=True,
                           fs_root_ok=False)
                    and leaf.startswith("rollout-") and leaf.endswith(suffix)
                    and os.path.isfile(resolved) and resolved not in out):
                out.append(resolved)
    return out


def _gemini_home() -> str:
    """Gemini CLI's own data dir (`<GEMINI_CLI_HOME or ~>/.gemini`), NOT
    fused's Gemini root (`agent_roots.gemini_dir()`) — the CLI keeps this one,
    and erase (and the recap's cleanup) are its only readers. Resolved by
    `gemini_health.config_dir`, the one place that reads the CLI's own
    override, as `_codex_home` resolves Codex's. A function so a test can
    point it at a tmp dir."""
    from fused_render import gemini_health

    return gemini_health.config_dir()


_GEMINI_SHORT_ID_LEN = 8


def _gemini_chat_files(session_id: str) -> list[str]:
    """Every chat file Gemini CLI keeps for `session_id` — the realpaths,
    ready to remove. `<gemini home>/tmp/<project>/chats/session-<ts>-<short>.jsonl`
    (and `.json`, the older shape), where `<short>` is the id's first eight
    characters (`deriveSessionShortId` in the CLI; verified in 0.65.0's
    source, D15). Eight characters are not an id, so a hit counts only when
    the chat's OWN recorded `sessionId` is this id: the first record of a
    `.jsonl` (the CLI's metadata line) or the top-level key of a `.json` —
    never a substring of the text, which another chat could carry in a
    message that merely mentions this id. A neighbour sharing the prefix
    stays, and so does an unreadable file.

    Same discipline as `_codex_rollout_files`: the id is refused unless it is
    a name, `glob.escape`d so it is never a pattern, and a hit is kept only
    when its REALPATH is a regular file inside the realpath of the `tmp` dir
    it was globbed under and its leaf still reads `session-…-<short>.json(l)`."""
    import glob

    if not _SESSION_ID_SHAPE.match(session_id) or session_id in (".", ".."):
        return []
    short = session_id[:_GEMINI_SHORT_ID_LEN]
    if len(short) < _GEMINI_SHORT_ID_LEN:
        return []
    base = os.path.join(_gemini_home(), "tmp")
    if not os.path.isdir(base):
        return []
    base_real = os.path.realpath(base)
    out: list[str] = []
    for ext in (".jsonl", ".json"):
        suffix = "-" + short + ext
        pattern = os.path.join(glob.escape(base), "*", "chats",
                               "session-*" + glob.escape(suffix))
        for hit in glob.glob(pattern):
            resolved = os.path.realpath(hit)
            leaf = os.path.basename(resolved)
            if not (is_within(resolved, base_real, strict=True, fs_root_ok=False)
                    and leaf.startswith("session-") and leaf.endswith(suffix)
                    and os.path.isfile(resolved) and resolved not in out):
                continue
            try:
                with open(resolved, "rb") as fh:
                    head = fh.read(1 << 20).decode("utf-8", "replace")
            except OSError:
                continue
            if _gemini_chat_owner(head, ext) == session_id:
                out.append(resolved)
    return out


def _gemini_chat_owner(head: str, ext: str) -> str:
    """The `sessionId` a Gemini chat file records as its own, from its first
    MiB: the first line's record for `.jsonl`, the top-level object's key
    for `.json` (the whole object when it fits, else the key where the CLI
    writes it — first in the object). "" when the file does not say."""
    if ext == ".jsonl":
        first = head.lstrip().split("\n", 1)[0]
        try:
            record = json.loads(first)
        except ValueError:
            return ""
    else:
        try:
            record = json.loads(head)
        except ValueError:
            m = re.match(r'\s*\{\s*"sessionId"\s*:\s*"([^"\\]*)"', head)
            return m.group(1) if m else ""
    if not isinstance(record, dict):
        return ""
    sid = record.get("sessionId")
    return sid if isinstance(sid, str) else ""


def _every_rule_behind(key: str) -> list[str]:
    """Every recurring rule that could put this task back on the board, named
    once. DELETE's discovery, and a different question from `_rules_behind`'s.

    The tie that matters is WHERE THE RULE'S NEXT RUN LANDS, not which task its
    old runs ended up in — so the predicate is the rule's own session resolving
    to this task's key, read with `_entry_session` exactly as `_collect` files
    entries. That finds a same-session rule even between occurrences, when the
    materialiser has minted nothing and the rule leaves no pending row to read
    a `template_id` off (its next mint would land back on this key, `created`
    newer than the tombstone, and revive the row — `_deleted`).

    What it deliberately does NOT do is follow `template_id` off the task's own
    entries: a `new_task_each_run` series mints every future run into a FRESH
    session, so one of its spent runs being this task ties the series to the
    task's PAST, not its future — deleting that one run's row must not kill the
    live series, nor the pending occurrences that belong to other tasks. Those
    rules keep minting; only this task's own rows go.

    `schedule.cancel` cancels a recurring template together with its pending
    occurrence, so a matched rule dies whole."""
    rules: list[str] = []
    for entry in schedule.list_entries():
        if entry.get("state") != schedule.RECURRING:
            continue
        entry_id = str(entry.get("id") or "")
        if entry_id and entry_id not in rules and _entry_session(entry) == key:
            rules.append(entry_id)
    return rules


def _rules_behind(entries: list[dict]) -> list[str]:
    """The recurring templates this task's still-pending occurrences came from,
    each named once. Only PENDING occurrences count: a template whose runs are
    all spent is not going to produce another one on its own, and cancelling it
    would be this verb reaching past the task it was asked about."""
    rules: list[str] = []
    for entry in entries:
        if str(entry.get("state") or "") != schedule.PENDING:
            continue
        template_id = str(entry.get("template_id") or "")
        if template_id and template_id not in rules:
            rules.append(template_id)
    return rules


# --------------------------------------------------------------- the queue verbs
# ONE TASK IN PROGRESS PER FOLDER, from the client's side. Three POSTs, and they
# exist because the client cannot derive any of them: who holds a folder is a
# fact the queue manager keeps (`queue_manager.owner`), and a page guessing it
# is how two views end up disagreeing about one task.
#
# ALL THREE CARRY THE D3 X-FUSED HEADER, unlike every other write in this file.
# The reads here are unguarded and so is `POST /api/tasks/read` — it moves a
# badge, it does not run code — but these START WORK: admit spawns a turn or
# stores a message that will spawn one, skip moves a message to the head of the
# line it is about to go out of, and decide releases a parked agent. That is the
# exact pair (schedule / unschedule) the header guard covers next door in
# routers/schedule.py, and a blind cross-origin POST must not reach any of them.
#
# THE BODIES ARE PLAIN DICTS, not pydantic models like the archiving verbs above,
# and for the reason `api_schedule_shot` documents: a required model field is
# validated by FastAPI BEFORE any of our code runs, so a malformed body would be
# answered with an unguarded 422 rather than with the guard's 403. A guarded
# endpoint reads its own body.
#
# AND ALL THREE NOW HAND THE DECISION TO ONE PLACE (PR 2, 2026-09-17). The
# manager below is the single record of who owns a folder and who is behind
# them; these endpoints state an EVENT ("this chat wants to send", "this one
# next", "this card is answered") and read the answer back. Nothing here derives
# a line any more.


# ------------------------------------------------------------- wiring the manager
# `queue_manager` owns the index and none of the machinery: spawning a turn,
# replaying a decision and reading whether a session is running are all things
# this process can do and that module must not import (the scheduler, this
# router and the permission server all reach the manager, so an import edge the
# other way is a cycle — see `queue_manager.set_factory`). The five callables
# below are that machinery, and `_wire_manager` is the hook.


def _queue_spawn(folder: str, task_key: str) -> dict | None:
    """Start the turn one queued task is waiting for — the manager's `spawn`.

    `{"run_id", "session_id"}` for a message that went, None when the task names
    no work any more (the entry was cancelled, or another dispatcher got it),
    and `schedule.SpawnBusy` for a conversation that cannot take it YET — the
    manager leaves a busy item at the head of its line rather than dropping it.

    ONE SLOT PER TASK, SO ONE MESSAGE PER SPAWN: whichever of the task's waiting
    messages is OLDEST. Message order in a conversation is the conversation, and
    a line that held a slot per message would run the second thing typed first
    whenever the first one was held.

    ASKED OF THE STORE AND NOT OF THE KEY, even for a `pending:<entry-id>` key
    that names an entry outright. The named entry is usually the one that goes —
    it is the task's own oldest by construction — but it is not always THERE: a
    queued chat whose first message the user cancelled still has the second one
    behind it, filed under the leader's key, and dispatching the key's own id
    would answer None and drop a message the user is still owed
    (test_a_cancelled_leader_does_not_orphan_its_follower).

    `folder` is not read: the entry carries its own target, and a key that named
    a different tree than the line it stands in would be the index disagreeing
    with the store rather than something to reconcile here."""
    entry_id = _oldest_due_entry(task_key)
    if not entry_id:
        return None
    started = schedule.dispatch_entry(entry_id)
    session_id = str((started or {}).get("session_id") or "")
    if session_id:
        # A TURN JUST BEGAN ON THIS SESSION, and the manager is the one caller
        # that knows it (Akshil's list audit, 2026-09-18). The watcher may still
        # hold this session's `turn_ended` stamp from the previous turn; only a
        # newer mark or a strictly newer registry mtime clears it, and a
        # hand-off inside the same second — or a registry row that never left
        # `busy` — clears neither, so the row read "done" while the next turn
        # ran. The page marks its own sends this way; the queue marks the ones
        # it dispatches.
        try:
            tasks_watch.mark_running(session_id)
        except Exception:  # noqa: BLE001 — a missed mark is the old behaviour
            logger.debug("could not mark %s running", session_id, exc_info=True)
    return started


def _oldest_due_entry(task_key: str) -> str:
    """The id of the earliest message this TASK has waiting to go right now, or
    "" for a task with nothing due.

    `_due_pending`'s three conditions read for one task (pending, due by
    `_queue_at` so a Run now counts, and a folder to wait on), filed by the
    listing's own rule so the key asked about is the key the row was built
    under (`_entry_key`)."""
    entries = schedule.list_entries()
    by_id = _by_entry_id(entries)
    now = time.time()
    best: tuple[float, str] | None = None
    for entry in entries:
        if str(entry.get("state") or "") != schedule.PENDING:
            continue
        due = _queue_at(entry)
        if not due or due > now:
            continue
        if _entry_key(entry, by_id) != task_key:
            continue
        entry_id = str(entry.get("id") or "")
        if entry_id and (best is None or due < best[0]):
            best = (due, entry_id)
    return best[1] if best else ""


def _queue_deliver(answer: dict) -> None:
    """Replay one held card decision — the manager's `deliver`.

    WHAT WAS HELD IS THE ARGUMENTS, NOT A VERDICT (see `api_queue_decide`), so
    this is one call: `agent._decide` applies every rule it has — the scope
    downgrade, the mode switch, the answer validation, the first-writer-wins
    latch — against the run AS IT NOW IS, which is the whole reason the raw
    arguments were what got stored."""
    agent = project_queue.agent_module()
    raw = (answer or {}).get("raw")
    if agent is None or not isinstance(raw, dict) or not raw:
        logger.debug("queue: nothing to deliver for %r", answer)
        return
    agent._decide(**raw)


def _queue_identity(task) -> tuple[str, str]:
    """`(session, run id)` to ask the status sync about, from either a bare task
    key or the manager's owner/item RECORD.

    A RECORD AND NOT A KEY, because half the index knows a conversation by a
    name the registry has never heard: a `pending:<entry id>` owner is filed
    under the entry that made it, a brand-new chat under the run it started, and
    a status read that could only ask about the label answered "dead" for a turn
    that was very much alive (`queue_manager.reconcile`). The record carries all
    three names; the key form is what a caller with only a label has, and the
    label is tried as BOTH — a session id and a run id are both just directory
    names from here, and asking the wrong one costs a miss, never a wrong yes.

    An `admit:` placeholder names no process at all (it exists precisely because
    there is none yet), so it is never asked about."""
    if isinstance(task, dict):
        label = str(task.get("task") or "")
        session = str(task.get("session_id") or "")
        run_id = str(task.get("run_id") or "")
    else:
        label = str(task or "")
        session = run_id = ""
    if label.startswith(queue_manager.PLACEHOLDER_PREFIX):
        return session, run_id
    if label and not tasks_store.pending_entry(label):
        session = session or label
        run_id = run_id or label
    return session, run_id


def _run_dir_alive(run_id: str) -> bool:
    """Does this run id name a run dir whose process is still up?

    THE TIE-BREAKER THE REGISTRY CANNOT GIVE. A turn that started a second ago
    has no mark and no registry row, but it does have a run dir with a live pid
    in it — and `reconcile` asking "is this owner still there" has to be told
    yes, or the index hands the folder to the next task while the first one is
    still opening its transcript."""
    if not run_id or project_queue.bad_id(run_id):
        return False
    agent = project_queue.agent_module()
    if agent is None:
        return False
    run_dir = os.path.join(str(getattr(agent, "RUNS", "")), run_id)
    if not os.path.isdir(run_dir):
        return False
    return project_queue.run_alive(agent, run_dir)


def _queue_running(task) -> bool:
    """Is a turn open in this task right now — the manager's `running`.

    THE SAME STATUS SYNC THE LISTING READS, and deliberately only its registry
    half: `tasks_watch.is_marked_running` (the sender's own word that a turn
    just started, which covers the seconds before the CLI registers) over
    `live_from_registry` (the process's own status). The transcript-tail
    fallback is not asked — the manager consults this as a TIE-BREAKER on load
    and restart (design.md), where a tail that reads warm because a turn ended
    forty seconds ago would hold a folder for nobody.

    …and the run dir last (`_run_dir_alive`), which is the only channel that
    answers during the seconds between a spawn and its registration."""
    session, run_id = _queue_identity(task)
    if session:
        if tasks_watch.is_marked_running(session):
            return True
        verdict = tasks_watch.live_from_registry(session)
        if verdict and verdict[0]:
            return True
    return _run_dir_alive(run_id)


def own_run_alive(session_id: str = "", run_id: str = "") -> bool:
    """Is the process THIS SEND ALREADY HAS still going — the one question both
    of the queue's doors have to ask a FORCED chat.

    `POST /api/tasks/queue/force` starts a run in a folder the index gives to
    somebody else ON PURPOSE (it is the flag-off behaviour for one message), so
    from the index's side that conversation is a STRANGER in the tree for the
    rest of its life: the admission next door answered `run: false` and the run
    gate refused "this folder has another task in progress" — for the SECOND
    message of a chat whose own process is sitting right there waiting for it.
    A chat can always talk to its own live run; that is the inbox-absorb case
    the chat has had since long before this feature, and it spawns nothing.

    ASKED OF THE SAME STATUS SYNC THE MANAGER IS WIRED TO (`_queue_running`), so
    the two doors and the index cannot disagree in the same second about whether
    a process is there: the sender's own mark, then the live registry, then the
    run dir — which is the only channel that answers in the seconds between a
    spawn and its registration.

    THE NAMES ARE TAKEN EXACTLY AS THE CALLER GAVE THEM (`task: ""`). A door
    asking "is MY run alive" must not have one of its ids tried as the other:
    `_queue_identity` folds a bare label into both fields, and a session id
    tried as a run id could name a stranger's run dir and answer yes."""
    session_id = str(session_id or "")
    run_id = str(run_id or "")
    if run_id and project_queue.bad_id(run_id):
        run_id = ""
    if not session_id and not run_id:
        return False
    return _queue_running({"task": "", "session_id": session_id,
                           "run_id": run_id})


def _queue_blocked(task) -> bool:
    """Is this task parked on a card nobody has answered — the manager's
    `blocked`.

    The parked scan, read for one task: the bounded walk of the runs tree
    (`project_queue.scan_runs`) and the unanswered-request rule
    (`run_waiting`), which is the same pair the listing's `parked` column
    reads. A parked run holds no folder, which is why the manager wants it.

    MATCHED BY RUN TOO, not only by session: the cards belong to the RUN, and an
    owner the index knows only by its run id (a chat that has not minted a
    session, a `pending:` message the pump started) would otherwise read as "not
    parked" the moment it put a card up — and get its folder taken away while a
    human was looking at the card."""
    session, run_id = _queue_identity(task)
    if not session and not run_id:
        return False
    agent = project_queue.agent_module()
    if agent is None:
        return False
    for run in project_queue.scan_runs(agent):
        if not ((session and session in (run.get("sessions") or ()))
                or (run_id and str(run.get("run_id") or "") == run_id)):
            continue
        if project_queue.run_waiting(agent, run):
            return True
    return False


def _queue_pending_due() -> list[tuple[str, str, str]]:
    """`(folder, task key, entry id)` for every pending message that is waiting
    to go right now — the manager's `pending_due`, and what `reconcile` rebuilds
    its lines from.

    `_due_pending`'s rule over the whole store instead of one task, keyed by the
    listing's filing rule so a rebuilt line names the rows the page is drawing.
    A message with no folder (`queue_key` answers "" for `$HOME`, the filesystem
    root, a relative path) is in no line at all — it queues behind nothing and
    the scheduler dispatches it straight."""
    if not project_queue.enabled():
        return []
    entries = schedule.list_entries()
    by_id = _by_entry_id(entries)
    now = time.time()
    out: list[tuple[str, str, str]] = []
    for entry in entries:
        if str(entry.get("state") or "") != schedule.PENDING:
            continue
        due = _queue_at(entry)
        if not due or due > now:
            continue
        folder = project_queue.queue_key(str(entry.get("target") or ""))
        entry_id = str(entry.get("id") or "")
        if folder and entry_id:
            out.append((folder, _entry_key(entry, by_id), entry_id))
    return out


def _wire_manager() -> None:
    """Tell `queue_manager` how to build this process's manager.

    A FACTORY AND NOT AN INSTANCE, so importing this router costs nothing: the
    manager reads its index off disk and reconciles it against the scheduler's
    store on construction, and doing that at import time would make every
    `import fused_render.server` — including the ones a test does for one
    unrelated endpoint — touch the state dir. `queue_manager.get()` builds it on
    the first ask, which is the first time anything actually queues.

    Called at import, below. Idempotent: registering the same hook twice is one
    hook, and `reset_for_tests` is the seam a test uses to install its own
    manager in front of it."""
    queue_manager.set_factory(lambda: queue_manager.QueueManager(
        spawn=_queue_spawn,
        deliver=_queue_deliver,
        running=_queue_running,
        blocked=_queue_blocked,
        pending_due=_queue_pending_due,
        notify=tasks_watch.notify,
    ))


_wire_manager()


def _start_auto_retry() -> None:
    # Deferred: `auto_retry` imports this router.
    from fused_render.server import auto_retry

    auto_retry.start()


# The background retry of blocked tasks (D1717) is a machine duty: one process
# runs it, the one that runs the scheduler (`queue_manager.on_duties`).
queue_manager.on_duties("auto_retry", _start_auto_retry)


@router.post("/api/tasks/queue/admit")
def api_queue_admit(body: dict = Body(...),
                    x_fused: str | None = Header(default=None)):
    """May this chat send start a run right now — and if not, queue it.

    ASKED BEFORE THE SEND, NEVER AFTER. A composer that spawned first and queued
    second would have two runs in one folder for as long as the round trip takes,
    which is the single thing this feature exists to prevent. So the client asks,
    and gets one of two answers:

    * `{"run": true}` — go, exactly as before. The folder is free, or the thing
      holding it IS this session (a second message typed into a conversation
      that is already running is the inbox-absorb case the chat has always had,
      and gating it would be this feature refusing a send that touches nothing
      new). A short reservation is taken on the way out: between this answer and
      the CLI registering a session there is nothing on disk saying the folder is
      taken, and a second send landing in that window would be admitted into it.
      **AND THE SAME ANSWER FOR A CHAT WITH A LIVE RUN OF ITS OWN IN A FOLDER
      THE INDEX GIVES TO SOMEBODY ELSE** — which is exactly what
      `POST /api/tasks/queue/force` leaves behind, on purpose. That chat is a
      stranger in the tree for the rest of its life, so the claim below can only
      ever refuse it; the send is still an absorb into the process already
      there, and it spawns nothing (`own_run_alive`).
    * `{"run": false, ...}` — the words are SAFE and nothing spawned. The message
      is stored as an ordinary pending entry due now, in the same store the
      calendar, the queue popover and cancel already work against, so there is no
      second kind of waiting message to keep in step with. The answer says where
      in the line it landed and who is in front, which is what the bubble's chip
      prints.

    **The flag off answers `{"run": true}` and stores nothing**, which is what
    lets the client ask unconditionally and still behave exactly as main does.

    **AND EITHER ANSWER RINGS THE LONG-POLL.** The row changes on both roads —
    `queued` for a stored message, `in_progress` for an admitted one, the latter
    off the reservation this endpoint takes (`_running_now`) — and a page
    waiting on `/api/tasks/changes` should not sit out its own timeout to hear
    about a send it just made.

    The entry is created through the schedule router's own `create_entry`, so a
    queued send carries the model, the effort, the permission mode and the
    attachments the user actually chose. A queued message that differed from the
    one that would have gone had the folder been free would make this a feature
    that changes work rather than one that delays it.

    **A CHAT NEVER OVERTAKES ITSELF.** A session that already has due work
    waiting in the scheduler — an earlier message of its own that queued — is
    answered `run: false` and this message queues behind it, EVEN IF THE FOLDER
    IS FREE. Two reasons, and the second is the load-bearing one: message order
    in a conversation is the conversation, so the second thing typed must not be
    the first thing sent; and a client that spawned a turn into a session the
    scheduler is about to claim for the earlier message would put two `--resume`
    processes on one transcript. So the order flows through one place, and the
    answer carries `behind_own: true` — the folder may be perfectly free and
    there may be nobody ahead to name, and "after your previous message" is what
    the chip says then.

    A `follow_of` body (a second message typed into a chat whose first is still
    queued) is the same rule read through the leader, and an id that names no
    entry is a 400 rather than a silent fresh task — the client is looking at a
    queue that has moved on, and the honest answer is what makes it refetch.

    **`run_id` IS THE NAME A CHAT HAS BEFORE IT HAS A SESSION.** A new chat's
    first message is admitted with `session_id: ""` because Claude Code has not
    minted one yet, and the run that message starts is anonymous for as long as
    nothing has polled it. So the second message — which by then DOES carry a
    session id — asked about a folder held by a process neither id could match,
    and was told `#1 in line · behind a run in this folder`: queued behind
    itself (Akshil, folder qa-folder-b, 2026-09-12). The client passes the run
    it started; the folder's owner carries the run it is; equal run ids are one
    conversation whatever the session says (`queue_manager.is_free`). The other
    half of the same fix learns the run's session from the live registry by pid,
    so the anonymous window is now seconds rather than minutes
    (`project_queue.run_sessions`).

    **`draft_key` IS THE DRAFT THIS SEND SPENT**, and it is how a queued chat
    keeps the name it already had. A session-less composer autosaves under
    `new:<file>` and the listing numbers that key, so the row the reader has been
    watching is TASK-057 before a word of it has gone anywhere. Queueing it used
    to mint a SECOND number for `pending:<entry-id>` and leave the spent key in
    `task_ids.json` for ever — the reader watched TASK-057 become TASK-058 on the
    send, and every later listing paid a scan of the runs tree for a draft
    nothing would settle (`_settle_new_chats`). The client names the key it is
    spending, exactly as the run it would otherwise have started names it
    (`agent._start`'s `meta.json draft_key`), and the entry inherits both the
    number and the delete (`schedule.spend_chat_draft`). Optional, and ignored
    when the folder was free: a send that RUNS spends its draft the way it always
    did, through the run it starts.

    **A WORDLESS SEND IS REFUSED ONLY WHERE IT WOULD HAVE TO BE STORED.** The
    composer lets a user send pictures with no words, and into a free folder
    that is an ordinary send this must not stand in the way of — so the message
    is not looked at until the answer is "queue it". At that point it has to
    become a scheduled entry, and `schedule.create` refuses one with no message
    whatever it is carrying ("message: cannot be empty" — pictures are not words
    and the row would have nothing to say). Mirrored here rather than routed
    around: answering `run: true` to dodge the store would put a second turn in
    a folder another task is holding, which is the one thing this endpoint
    exists to prevent. So it is a 400 with the store's own sentence, and the
    client keeps the words in the composer.
    """
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard

    message = body.get("message")
    message = message if isinstance(message, str) else ""
    session_id = str(body.get("session_id") or "")
    # The run this chat already has in flight, when it has one. A new chat's
    # first message is admitted with NO session (there is none yet), so the run
    # it starts is the only name the conversation has until Claude Code mints
    # one — and without it the second message queued behind the chat's own
    # process (Akshil, 2026-09-12). Validated like every other id that reaches
    # a path: a run id is a directory name under the runs tree.
    run_id = str(body.get("run_id") or "")
    if run_id and project_queue.bad_id(run_id):
        return _error("run_id: not a run id — no leading dot, no separator",
                      status=400)
    if not project_queue.enabled():
        # Nothing is read, nothing is resolved and nothing is stored: with the
        # flag off this endpoint is a constant, and the client's send path is
        # main's byte for byte.
        return {"run": True}

    resolved, refusal = schedule_api.resolve_target(body.get("project"),
                                                    "project")
    if refusal is not None:
        return refusal
    key = project_queue.queue_key(resolved)
    if not key:
        # A folder with no queue (an expert's home): nothing to claim and nothing to wait behind. Without this
        # the claim below refuses the empty key and the message is stored as if the folder were busy.
        return {"run": True}
    # The store, read once, and ONLY where this send has something to be behind:
    # a brand-new chat's first message names neither a session nor a leader and
    # pays nothing for either question.
    follow_of = str(body.get("follow_of") or "")
    by_id = _by_entry_id() if (session_id or follow_of) else {}
    if follow_of and by_id.get(follow_of) is None:
        return _error(f"follow_of: no scheduled message with id {follow_of!r}",
                      status=400)
    behind_own = _behind_own(session_id, follow_of, by_id)
    # THE TASK THIS SEND BELONGS TO, which is what the manager keys on — the
    # session, else the key its leader is filed under for a message typed behind
    # another, else the run this chat already has in flight. That last one is
    # `run_id`'s whole job here: a new chat's first message is admitted before
    # Claude Code has minted a session, so the run it started is the only name
    # the conversation has, and a second message that could not say "that owner
    # is me" queued behind itself (Akshil, 2026-09-12).
    manager = queue_manager.get()
    chat_key = _admit_key(session_id, follow_of, by_id) or run_id
    # A FORCED CHAT IS NEVER QUEUED AGAIN (`queue_manager.mark_forced`, and
    # `api_queue_force`'s docstring for the rule). The folder belongs to
    # somebody else and always will — that is what the force left behind — so
    # the claim below can only ever refuse, and refusing would queue a
    # conversation the user has explicitly taken out of the queue.
    #
    # AFTER `behind_own` AND NEVER BEFORE IT, exactly like the `own_run_alive`
    # arm under it: a chat with an earlier message of its own still waiting is
    # still not allowed to overtake itself. That message is waiting in the
    # STORE rather than in a line, and the tick dispatches it down the
    # flag-off road (`schedule._tick_queued`), so the order a conversation was
    # typed in is what it is sent in.
    forced_names = [name for name in (chat_key, session_id, run_id) if name]
    # …AND THE DOOR TEACHES THE MARK ITS NEW NAME: a forced new chat was marked
    # under its run id; this is the first send that also carries the session
    # Claude Code minted (Bugbot, PR #1296).
    learn = getattr(manager, "learn_forced", None)
    if learn is not None and len(forced_names) > 1:
        learn(*forced_names)
    if not behind_own and manager.is_forced(*forced_names):
        return {"run": True}
    # THE NAME THIS SEND OWNS THE FOLDER UNDER, minted here when the send has
    # none of its own (`_owner_token`).
    owner_token = chat_key or _owner_token(body)
    # ONE DECISION, NOT A LOOK AND THEN A WRITE. `is_free` then `started` is two
    # acquisitions of the manager's lock with a gap in between, and two sends
    # into one free folder arriving on two request threads both heard "free" and
    # both spawned. `claim_for_send` is the check and the filing under one lock:
    # `ok` True means the folder is this task's from here, False that somebody
    # else got it and this message queues.
    #
    # Asked at all only once this chat has nothing of its own in the line: an
    # owner filed here would be a folder held for a send that is about to be
    # queued anyway.
    #
    # A folder ALREADY OWNED BY THIS TASK is claimed by it: a second message
    # typed into a conversation that is running is the inbox-absorb case the
    # chat has always had, and the answer is `run: true` so the send goes down
    # the client's ordinary path (`agent._send`) rather than starting a second
    # process.
    claim_token = ""
    if behind_own:
        ok = False
    else:
        ok, _took, claim_token = manager.claim_for_send(key, owner_token, run_id,
                                                         session_id)
        if not ok and own_run_alive(session_id, run_id):
            # A FORCED CHAT, TALKING TO ITS OWN RUN (PR 2, 2026-09-21). The
            # folder is somebody else's and always will be — `queue/force`
            # started this run beside its owner on purpose — so the claim above
            # can only ever refuse, and refusing is the wrong answer: there is a
            # live process of this chat's own in that tree and the send is an
            # inbox absorb into it (`agent._send`), not a second spawn.
            #
            # NO CLAIM AND NO STORE. Taking the folder would evict an owner this
            # verb promised never to interrupt, and storing the message would
            # queue it behind the very run it is addressed to.
            #
            # AFTER `behind_own`, NEVER BEFORE IT: a chat with an earlier
            # message of its own still waiting is still not allowed to overtake
            # itself, live run or not (see the docstring — message order in a
            # conversation is the conversation).
            return {"run": True}
    if ok:
        # THE FOLDER IS THIS TASK'S FROM HERE, and that record is the gate's —
        # nothing on the listing reads it. The row turns `in_progress` the way
        # every send's does, flag or no flag: the page marks the session as it
        # sends (`POST /api/tasks/running`, #1163) and that mark rings the poll.
        # Ringing here as well was the same bell twice about a row that had not
        # changed yet.
        resp: dict = {"run": True}
        # THE CLAIM TOKEN RIDES ALONG (2026-09-17, Bugbot PR #1194): the client
        # echoes it back on the run request as `queue_claim`, and
        # `claude_agent/gate.py::_folder_busy` consuming it there is the proof this
        # send is the one `claim_for_send` just counted, so the gate looks
        # rather than claiming a second time. `claim_for_send` only fails to
        # mint one when `ok` is False, which never reaches here.
        if claim_token:
            resp["claim"] = claim_token
        if not chat_key:
            # A NAMELESS SEND GETS ITS NAME BACK. The client is untouched in
            # this PR and ignores the field; the run it is about to start
            # replaces the placeholder through the spawn site
            # (`claude_agent/gate._file_owner` → `queue_manager.started`), and the
            # token is here so the composer can eventually say "that owner is
            # me" without waiting for a run id.
            resp["owner_token"] = owner_token
        return resp

    if not message.strip():
        return _error("message: cannot be empty — this folder is busy, and a "
                      "send with no words has nothing to queue", status=400)

    try:
        # `schedule._now()` and not this module's clock: the entry's due time is
        # compared against the scheduler's own `now` on every tick, and two
        # clocks over one comparison is how a message due "now" lands a second in
        # the future and waits a whole tick for nothing.
        #
        # `origin="chat"` AND NOT A FIELD OF THE BODY: this endpoint is the one
        # thing a chat's own queued message comes through, so the fact is the
        # endpoint's to state rather than the request's to claim. It is what
        # keeps this message from shutting the composer it was typed into
        # (`_queue_summary`), and a body that could set it would let the New
        # task form silently opt a calendar message out of the block it is
        # supposed to cause.
        entry = schedule_api.create_entry(resolved, dict(body, message=message),
                                          schedule._now(), origin="chat")
    except schedule.BackendRefused as exc:
        return JSONResponse(exc.body, status_code=400)
    except ValueError as exc:
        return _error(str(exc), status=400)

    # THE DRAFT THIS SEND SPENT, settled BEFORE anything is numbered below —
    # `_task_number` allocates, and the whole point of the rekey inside is that
    # it finds the number already sitting on `pending:<entry-id>` and mints
    # nothing. The schedule router owns the move because it owns the other one
    # exactly like it (a scheduled form's `draft_id`), and one copy is what keeps
    # the two from drifting. Best-effort and silent: see its docstring.
    schedule_api.spend_chat_draft(body.get("draft_key"), entry,
                                  sent=str(body.get("message") or ""))

    # The row this message landed on, read the same way the listing files it:
    # the session it named, else the LEADER's key for a follower, else its own
    # pending key. The entry is added to the index because it is a second old
    # and nothing else has seen it yet.
    task_key = _entry_key(entry, dict(by_id, **{str(entry.get("id") or ""): entry}))
    # AND INTO THE LINE. The store is where the message lives; the manager is
    # where its turn is decided, and a message that was only written would sit
    # there until the next tick happened to notice it.
    #
    # A FOLLOW-UP IS NOT A SECOND SLOT. The entry still carries `follow_of` —
    # the store needs it to file the message on the right row — but the manager
    # keys by TASK, and a message typed into a chat that is already queued has
    # its leader's key, so this `enqueue` finds it already standing there and
    # changes nothing. Which is exactly the design: a follow-up is a message on
    # a task, not another task in the line.
    manager.enqueue(key, task_key, str(entry.get("id") or ""))
    tasks_watch.notify({task_key})
    # ONE COLLECTION FOR BOTH HALVES of the answer, the shape run-now's queued
    # arm already uses: where this message landed in the line and what its task
    # is CALLED are two questions about the same set of tasks, and collecting is
    # a glob over every transcript on the machine.
    tasks = _collect()
    place = _queue_place(task_key, tasks)
    # Placed after the line is derived, never before: `_task_number` fills in
    # the task's project/target/order, and `_queue_lines` is a fact about
    # entries and sessions that must be read the same way the listing reads it.
    number = _task_number(task_key, tasks)
    return {"run": False, "entry": entry, "key": task_key,
            # WHAT THIS CHAT IS NOW CALLED — minted here rather than waited for.
            # See `_task_number`: the chip under a queued bubble names the task,
            # and a brand-new chat's first queued message had no number until
            # the next listing. "" only where the task itself has gone.
            "task_id": number,
            "position": place["position"], "ahead": place["ahead"],
            "ahead_title": place["ahead_title"],
            # The task key behind the name, so the bubble's "behind TASK-041"
            # opens a chat that has no session yet (`pending:<entry>`).
            "ahead_key": place["ahead_key"],
            # WHERE "behind TASK-041" GOES when the chip is clicked — the
            # holder's session and target, `taskHref`'s own pair. Both "" for a
            # holder with no session yet, and the chip then says the words
            # without the link.
            "ahead_session": place["ahead_session"],
            "ahead_target": place["ahead_target"],
            # WHY it queued, where the line alone cannot say: the folder can be
            # free and the position 0 with nobody ahead, and this is still a
            # message waiting on an earlier one of its own.
            "behind_own": behind_own}


def _owner_token(body: dict) -> str:
    """A name for an admission that has none — `admit:<something>`.

    A BRAND-NEW CHAT'S FIRST SEND NAMES NOBODY: there is no session (Claude Code
    mints one inside the spawn) and no run (the spawn has not happened — this
    endpoint is what says it may). So the admission filed no owner at all, the
    folder went on reading free, and a second nameless send arriving in that
    window was admitted straight into it — the exact race `claim` exists to
    settle, walked around because there was nothing to write down.

    THE IDENTITY THE CLIENT ALREADY SENDS, where it sends one. `draft_key` is a
    session-less composer's own key (`new:<file>`) and it is stable across that
    composer's sends, so two messages typed into one new chat claim one owner
    rather than fighting over the folder. Otherwise a uuid, which is a name that
    is at least unique — the placeholder's job is to be SOMEBODY, and it expires
    on its own (`queue_manager.PLACEHOLDER_TTL`) because no process exists yet
    to send the event that would free it."""
    for field in ("draft_key", "pane", "turn", "client_id"):
        value = str(body.get(field) or "").strip()
        if value:
            return queue_manager.PLACEHOLDER_PREFIX + value
    return queue_manager.PLACEHOLDER_PREFIX + uuid.uuid4().hex


def _admit_key(session_id: str, follow_of: str, by_id: dict) -> str:
    """The TASK KEY an incoming chat send belongs to: the session it names, else
    the key its LEADER is filed under for a message typed behind another, and ""
    for the first message of a brand new chat.

    `_entry_key`'s filing rule read from the request side, in one place because
    two things ask it of the same body — whether this chat already has work of
    its own waiting (`_behind_own`) and whether the folder it is sending into is
    already its own (the manager's `is_free`). Two spellings of "which task is
    this" would let those two disagree about one send.

    A leader that names no entry is answered "" rather than guessed at; the
    endpoint has already refused that body with a 400."""
    if session_id:
        return session_id
    if not follow_of:
        return ""
    leader = by_id.get(follow_of)
    return "" if leader is None else _entry_key(leader, by_id)


def _behind_own(session_id: str, follow_of: str, by_id: dict) -> bool:
    """Has this chat already got a message of its own waiting to be claimed?

    The same task key on both sides and nothing cleverer: the incoming send's
    key (its session, else the key its leader is filed under) against the key of
    every PENDING entry that is already due. Due, because a message scheduled
    for next Tuesday is not in front of anything — it is waiting on the clock,
    and queueing behind it would park this send until Tuesday.

    A send with neither a session nor a leader is the first message of a brand
    new chat and can be behind nothing."""
    mine = _admit_key(session_id, follow_of, by_id)
    if not mine:
        return False
    now = time.time()
    for entry in by_id.values():
        if str(entry.get("state") or "") != schedule.PENDING:
            continue
        due = _queue_at(entry)
        if not due or due > now:
            continue
        if _entry_key(entry, by_id) == mine:
            return True
    return False


def _queue_place(task_key: str, tasks: dict[str, dict] | None = None) -> dict:
    """Where one task stands right now — `{"position", "ahead_key", "ahead",
    "ahead_title", "ahead_session", "ahead_target"}`, re-derived from scratch,
    or from a collection the caller already holds.

    `ahead_key` rides along for the same reason the row carries it (`_row`'s
    `queue_ahead_key`): a holder that has not minted a session yet can still be
    LINKED to — it is a `pending:<entry>` row with a number — and an answer
    that named it only in words would leave the one surface that has just
    changed the line unable to click through to what is in front of it
    (round-3 review, 2026-09-12).

    The three endpoints below all answer with a place in a line, and all three
    have just CHANGED that line (stored an entry, skipped to the head, held an
    answer). Re-READING it is the only honest way to report it: the manager's
    index is one table and another window may have moved it in the same second,
    and a number computed before the event was handed over would be a promise
    about a queue that no longer exists.

    ONE TASK'S SLOT AND NOT THE WHOLE TABLE (PR 2, 2026-09-17):
    `queue_manager.place()` answers exactly the question this asks, where
    `positions()` would hand back every line on the machine for one row. The
    naming half is unchanged — `_name_ahead` still needs the Tasks collection,
    which is why `tasks` is still read.

    Position 0 with no name is the answer for a task the manager does not place
    — the folder freed between the write and this read, most often — and the
    client prints "runs next" for it rather than "#0 in line".

    Passing `tasks` is for the ONE caller that needs a second Tasks fact in the
    same reply (run-now, which also names who is ahead): the collection is a
    glob over every transcript on the machine, and it is the same collection
    both answers are about."""
    if tasks is None:
        tasks = _collect()
    queue: dict[str, dict] = {}
    manager = queue_manager.peek() if project_queue.enabled() else None
    if manager is not None:
        # `peek` for the same reason `_queue_lines` reads that way: every caller
        # of this has ALREADY fired its event through `get()`, so the manager is
        # there — and the one road that has not (a place asked on a listing) must
        # not build it.
        spot = manager.place(task_key)
        if int((spot or {}).get("position") or 0) > 0:
            queue[task_key] = _queue_row(spot)
    _name_ahead(queue, {}, tasks)
    place = queue.get(task_key) or {}
    return {"position": place.get("position", 0),
            "ahead_key": place.get("ahead_key", ""),
            "ahead": place.get("ahead", ""),
            "ahead_title": place.get("ahead_title", ""),
            # The chip under a queued bubble links to the chat in front, the
            # same way the row does — one derivation, so the two surfaces cannot
            # send a reader to different places.
            "ahead_session": place.get("ahead_session", ""),
            "ahead_target": place.get("ahead_target", "")}


@router.post("/api/tasks/queue/skip")
def api_queue_skip(body: dict = Body(...),
                   x_fused: str | None = Header(default=None)):
    """Move one queued task's due work to the head of its folder's line.

    **IT NEVER INTERRUPTS THE RUN IN FLIGHT** (Akshil, 2026-09-12). Skip is a
    statement about the ORDER of what is waiting, not about what is happening:
    the holder keeps the folder until its turn ends, and this task goes first
    when it frees. So the answer is always position 1 and never "running now" —
    there is no gesture in this app that takes a folder off a live process.

    **`manager.skip` IS THE WHOLE MECHANISM** (PR 2, 2026-09-17): the task moves
    to index 0 of its folder's line — right behind the owner — and is marked
    promoted, which is what lights the ⤒ on the row. Newest press wins, so a
    later skip pushes this one to 2; that is the rule the old stamp ordering was
    trying to express, stated once in the index instead of re-derived from
    `priority_at` on every read.

    `schedule.set_priority` is still written and now means only one thing: the
    calendar page's existing queued display reads the store's flag. NOTHING
    ORDERS BY IT any more. Only the task's DUE work is promoted — a message the
    same task has scheduled for next Tuesday is not in this line and jumping it
    to the head of one would be this verb silently rescheduling work nobody
    asked about.

    REFUSED (400) WHEN THE TASK IS NOT QUEUED, rather than quietly setting a flag
    that does nothing: "skip the queue" on a task that is not in one is a client
    that is looking at a stale row, and the honest answer is what makes it
    refetch. A task holding a HELD ANSWER is already at the head by definition
    (an answer outranks every message in its folder), so it is answered `ok` and
    nothing is written.

    **`{entry_id}` IS AN ALTERNATIVE TO `{key}`, and the chip in the chat sends
    it** (round-2 review, 2026-09-12). A task key is not a constant: a queued
    new chat is `pending:<leader entry>` until its leader's run mints a session,
    and then the whole row REKEYS onto that session. A Skip button holding the
    key it was painted with would, a second after the leader fired, name a row
    that no longer exists — a 404 on the one gesture the user is watching the
    line for. The entry id never moves, so the entry is what the chip names and
    the key is resolved here through the listing's own filing rule
    (`_entry_key`), which is the same answer the row was built under. The
    response is unchanged either way.
    """
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard

    key = str(body.get("key") or "").strip()
    entry_id = str(body.get("entry_id") or "").strip()
    if not key and not entry_id:
        return _error("key or entry_id: required", status=400)
    if not project_queue.enabled():
        return _error("project queue is off", status=409)
    if not key:
        by_id = _by_entry_id()
        entry = by_id.get(entry_id)
        if entry is None:
            return _error(
                f"entry_id: no scheduled message with id {entry_id!r}",
                status=404)
        key = _entry_key(entry, by_id)

    tasks = _collect()
    task = tasks.get(key)
    if task is None:
        return _error(f"no task with key {key!r}", status=404)
    now = time.time()
    manager = queue_manager.get()

    # ONE CALL, AND IT IS THE PRESS. `manager.skip` is the whole mechanism for
    # an answered task too — it moves to the head of the line like anything else
    # and newest press wins — so there is no held-answer arm here any more: a
    # second road to the same answer is a second set of rules to keep in step
    # with the first.
    #
    # Position 0 back is "this task stands in no line", which is the 400 the
    # docstring promises rather than a flag quietly set on nothing — UNLESS the
    # press itself started it. The folder was free, the pump handed it straight
    # over, and a task that is now RUNNING is the best possible outcome of "run
    # this next": answered 200, never refused.
    outcome = manager.skip(key) or {}
    if int(outcome.get("position") or 0) == 0 and not outcome.get("started"):
        return _error("not queued", status=400)

    # THE STORE'S FLAG, FOR THE CALENDAR AND NOTHING ELSE (see the docstring),
    # and only over THE FOLDER THIS TASK IS WAITING IN: a message the same task
    # has due into a DIFFERENT tree stands in a different line, and promoting it
    # here would be this verb silently reordering work nobody asked about. The
    # folder is the one the task's earliest waiting message is for, which is the
    # message the manager would spawn for it (`_queue_spawn`).
    waiting: list[tuple[float, str, str]] = []
    for entry in task["entries"]:
        if str(entry.get("state") or "") != schedule.PENDING:
            continue
        due = _queue_at(entry)
        if not due or due > now:
            continue
        folder = project_queue.queue_key(str(entry.get("target") or ""))
        entry_id = str(entry.get("id") or "")
        if folder and entry_id:
            waiting.append((due, folder, entry_id))
    folder = min(waiting)[1] if waiting else ""
    ids = [entry_id for _due, other, entry_id in waiting if other == folder]
    if ids:
        schedule.set_priority(ids, True)
    tasks_watch.notify({key})
    # WHO IS IN FRONT NOW, the way admit, decide and run-now all answer it
    # (`_queue_place`). The press has just changed this line and the chat has to
    # redraw it: without these the card could only paint the claim ("runs next")
    # and kept saying "behind TASK-041" about whatever was ahead BEFORE the press
    # until the next listing landed (🟡 review, 2026-09-12).
    #
    # RE-READ AFTER THE PRESS, not from the `tasks` in hand: that collection was
    # read before the skip moved the line, so placing against it would report
    # the order this endpoint had just replaced. `position` stays the promise
    # this endpoint makes (see the docstring) and is not taken from the read.
    place = _queue_place(key)
    return {"ok": True, "position": 1,
            "ahead_key": place["ahead_key"], "ahead": place["ahead"],
            "ahead_title": place["ahead_title"],
            "ahead_session": place["ahead_session"],
            "ahead_target": place["ahead_target"]}


# How far back from a transcript's end `_limit_resend_words` reads for the
# prompt the limit stopped, widest last. A prompt row can carry a pasted
# screenshot, so the first window may cut it.
_RESEND_WINDOWS = (256 * 1024, 8 * 1024 * 1024)


def _tail_window(path: str, size: int) -> tuple[list[str] | None, bool]:
    """(the non-blank lines of the last `size` bytes of `path`, whether that
    is the whole file). A mid-file seek's partial first line is dropped.
    (None, True) when the file cannot be read."""
    try:
        with open(path, "rb") as fh:
            fh.seek(0, os.SEEK_END)
            total = fh.tell()
            whole = total <= size
            # One byte BEFORE the window too: a window that opens right on a
            # line boundary then starts with that "\n", and dropping the
            # first (partial) piece drops only "" — never a complete line.
            fh.seek(0 if whole else total - size - 1)
            chunk = fh.read().decode("utf-8", "replace")
    except OSError:
        return None, True
    lines = chunk.split("\n")
    if not whole and lines:
        lines = lines[1:]
    return [ln for ln in lines if ln.strip()], whole


# An assistant row with one of these `stop_reason`s ended its turn; any other
# (`tool_use`, or none) was Claude still at work (D1707, `_resend_from`).
_TURN_END_REASONS = frozenset({"end_turn", "stop_sequence", "max_tokens"})
# …and the system rows the CLI writes once a turn is over.
_TURN_END_SUBTYPES = frozenset({"stop_hook_summary", "turn_duration"})


# The continue prompts (a comeback, a retry's resume): a turn that started on
# one is a continue still, never the reader's own words (D1707, D1717).
_CONTINUE_SAID = frozenset({schedule._said(schedule.COMEBACK_PROMPT),
                            schedule._said(schedule.RETRY_CONTINUE_PROMPT)})


def _resend_from(lines: list[str], whole: bool = False, *,
                 any_error: bool = False,
                 seen: set[str] | None = None) -> str | None:
    """`_limit_resend_words` over one window, newest row first: the words, ""
    for "not that case", None when the window ran out before the turn's start
    (`whole`: the window is the whole file, so its start is the turn's).

    `any_error` (`resay_words`, D1717): the turn broke on anything — an API
    error row of any kind, or a run that died with no reply — not only the
    usage limit. `seen` collects the uuids of the prompts whose words are
    returned.

    THE WHOLE TURN, not just its newest prompt (D1707): a prompt sent mid-run
    (a steer) after Claude had already worked on an earlier prompt of the
    same turn is not "the limit stopped it before any reply" — resending the
    steer alone would drop the task. So the walk goes on past the prompts above
    the limit row to the turn's start (a finished turn's last reply, the CLI's
    turn-end system row, an earlier API error that ended an attempt, or the
    file's start), and any work of Claude's in between is a task to continue.
    Two prompts with nothing between them (one queued behind the other) are
    sent together, oldest first."""
    # With `any_error` the turn is taken as broken from the start: the walk
    # only asks whether Claude did anything in it.
    limited = any_error
    prompts: list[str] = []

    def turn_start() -> str:
        return "\n\n".join(reversed(prompts)) if prompts else ""

    for line in reversed(lines):
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        if not isinstance(obj, dict) or obj.get("isSidechain"):
            continue
        kind = obj.get("type")
        if kind == "system":
            if prompts and obj.get("subtype") in _TURN_END_SUBTYPES:
                return turn_start()
            continue
        if kind == "assistant":
            if obj.get("isApiErrorMessage") is True:
                # The newest assistant row must be the limit's own; an older
                # API error (a retried 529) said nothing either.
                if not limited:
                    if not _limit_facts(line)[0]:
                        return ""
                    limited = True
                    continue
                if prompts:
                    # An earlier attempt's end: the turn starts below it.
                    return turn_start()
                continue
            message = obj.get("message")
            stop = (message.get("stop_reason")
                    if isinstance(message, dict) else None)
            if limited and prompts and stop in _TURN_END_REASONS:
                # The PREVIOUS turn's last reply: nothing of this one's.
                return turn_start()
            # Claude said something — a word or a tool call — in this turn
            # before the limit stopped it: there IS a task to continue.
            return ""
        if kind != "user":
            continue
        if _interrupt_at(obj) is not None:
            # Under the turn's prompts: the turn before was stopped there.
            return turn_start()
        message = obj.get("message")
        raw = tasks_store.first_text(message.get("content")
                                     if isinstance(message, dict) else "")
        if not obj.get("isMeta") and tasks_store.slash_command(raw):
            # A command — asked BEFORE `_prompt`, which files its envelope as
            # machinery and would let the walk cross it to an older prompt
            # the command replaced. Between the limited prompt and the limit
            # row (no prompt collected yet) it replaced that prompt: continue,
            # never resend. ABOVE the prompt (a `/model fable` switch, then
            # "yohoo") it ended the turn before it: the prompt is the turn's
            # start and is resent.
            return turn_start()
        prompt = _prompt(obj)
        if prompt is None:
            continue
        if not limited:
            return ""  # a prompt AFTER the limit row: not the limited turn
        words = tasks_store.strip_machinery(raw).strip()
        if not words or schedule._said(words) in _CONTINUE_SAID:
            return ""
        prompts.append(words)
        if seen is not None and isinstance(obj.get("uuid"), str):
            seen.add(obj["uuid"])
    if whole:
        # The file's first turn: the chat's very first message.
        return turn_start()
    return None


def _limit_resend_words(path: str) -> str:
    """The words to send again on Retry now (D1707): the reader's own prompt
    when the usage limit stopped it BEFORE Claude said anything, else "" (the
    scheduler then sends the continue prompt).

    "Continue the task you were working on" into a turn that never started is
    answered "Nothing in progress to resume" (2026-12-16, a chat on Fable whose
    first message hit the limit). What the reader wants is their message
    answered. Only their own words qualify: not the continue prompt itself (a
    comeback the limit stopped again is still a continue), not a slash
    command, not a send with no words (a screenshot alone — the text is all
    that is carried; attachments of the original send are not re-sent)."""
    if not path:
        return ""
    for size in _RESEND_WINDOWS:
        lines, whole = _tail_window(path, size)
        if lines is None:
            return ""
        found = _resend_from(lines, whole)
        if found is not None:
            return found
        if whole:
            return ""
    return ""


def resay_words(path: str, anchor: str = "") -> str | None:
    """What the Retry of a typed message whose run broke sends (D1717) — the
    press (`/api/schedule/resay`) and the background job alike, by the rule
    Retry now uses (D1707): the reader's own words, IN FULL from the
    transcript (never the listing's cut body), when the turn broke before
    Claude replied or called a tool; else `schedule.RETRY_CONTINUE_PROMPT`, so
    work already done is resumed, not restarted. Attachments are not carried
    (as Retry now's).

    `anchor` is the failed prompt's record uuid (the listing message's): own
    words that are not that prompt's are not trusted. None when the
    transcript cannot be read or the prompt is not found in it."""
    return resay_reading(path, anchor)[0]


#: `resay_reading`'s whys.
RESAY_UNREADABLE = "unreadable"
RESAY_MISMATCH = "mismatch"


def resay_reading(path: str, anchor: str = "") -> tuple[str | None, str]:
    """`(words, why)` — `resay_words` and why it has none: `RESAY_UNREADABLE`
    (no transcript, or the turn's start not found) or `RESAY_MISMATCH` (the
    broken turn's prompt is not `anchor`'s: another ask, a re-ask, came
    since). The press falls back to its own words only when unreadable
    (D1717)."""
    if not path:
        return None, RESAY_UNREADABLE
    for size in _RESEND_WINDOWS:
        lines, whole = _tail_window(path, size)
        if lines is None:
            return None, RESAY_UNREADABLE
        seen: set[str] = set()
        found = _resend_from(lines, whole, any_error=True, seen=seen)
        if found is not None:
            if not found:
                return schedule.RETRY_CONTINUE_PROMPT, ""
            if anchor and anchor not in seen:
                return None, RESAY_MISMATCH
            return found, ""
        if whole:
            return None, RESAY_UNREADABLE
    return None, RESAY_UNREADABLE


# ---- the background retry's reading of a row (D1717) -------------------------

#: How old a blocked streak may be and still be retried by the background job.
AUTO_RETRY_MAX_AGE_S = 7 * 24 * 3600.0

#: The background job's small store (`auto_retry`, in `tasks_store.STATE_DIR`):
#: `since` — when each task's current blocked streak began — `once`, `worded`
#: and `declined` (task key -> the streak start they belong to: its one
#: task-level retry spent, its first re-ask made, a person's Cancel of one)
#: and `accounts`.
AUTO_RETRY_FILE = "auto_retry.json"

# The marks every retry road stamps on the message it makes (D1707, D1716,
# D1717): a message carrying one is a retry, never a new ask.
_RETRY_MARKS = ("retry_of", "resent_from", "resay_of")
#: Message states whose message never ran (`_streak_marks`).
#: ("skipped": a cancelled or missed occurrence of a series, `_entry_state`.)
_NOT_RUN_STATES = (schedule.PENDING, schedule.CANCELLED, schedule.MISSED,
                   "skipped")


def _failed_message(row: dict) -> dict:
    """The row's newest message that RAN — the failed turn — past any
    message still waiting (a send booked for tomorrow is listed first)."""
    for m in row.get("messages") or []:
        if isinstance(m, dict) and not (
                not m.get("ran_at") and m.get("state") in _NOT_RUN_STATES):
            return m
    return {}


class RetryContext:
    """What `auto_retry_road` reads beside the row, read once per listing build
    or job pass: the scheduler's entries by id, the ids already asked again
    (`resent_from`), the stored streak starts, the enabled agents (None: all)."""

    def __init__(self, entries: list[dict], since: dict,
                 backends: set[str] | None, once: dict | None = None,
                 declined: dict | None = None) -> None:
        self.by_id = {str(e.get("id") or ""): e for e in entries}
        self.reasked = {str(e.get("resent_from")) for e in entries
                        if e.get("resent_from")}
        self.since = since
        self.backends = backends
        #: task key -> the streak start its one task-level retry was spent on
        self.once = once if once is not None else {}
        #: task key -> the streak start a person cancelled a job's re-ask in
        self.declined = declined if declined is not None else {}


def retry_context(entries: list[dict] | None = None) -> RetryContext:
    if entries is None:
        entries = schedule.list_entries()
    state = tasks_store.load_state(AUTO_RETRY_FILE)

    def part(name: str) -> dict:
        value = state.get(name)
        return value if isinstance(value, dict) else {}

    try:
        backends: set[str] | None = set(agent_registry.enabled_ids())
    except Exception:  # noqa: BLE001 — unknown agents: none is held back
        backends = None
    return RetryContext(entries, part("since"), backends, part("once"),
                        part("declined"))


# ---- what kind of failure blocked the row (D1717) ----------------------------
#
# ACCOUNT: the account or the service refused (the limit, a login, no seat, an
# overload, the network) — the probe cycle retries it, no cap. TASK: anything
# else (a run that died, a request the API rejected as such, an unrecognised
# error) — ONE automatic retry per blocked streak. LOCAL: a retry cannot even
# start (the CLI missing, the agent switched off) — it waits until that is
# seen fixed, then gets its one retry.
FAIL_ACCOUNT = "account"
FAIL_TASK = "task"
FAIL_LOCAL = "local"

# The API-error row's own type (`error`) and status (`apiErrorStatus`) decide
# first (D1717). Seen on real rows: `rate_limit` 429 (the plan's limit),
# `oauth_org_not_allowed` 403 (no seat), `authentication_failed`,
# `server_error` (529 overloaded, ENOTFOUND) — the account or the service;
# `invalid_request` ("Prompt is too long"), `model_not_found` 404 — the task.
_ACCOUNT_ERROR_TYPES = frozenset({
    "rate_limit", "oauth_org_not_allowed", "authentication_failed",
    "authentication_error", "permission_error", "billing_error",
    "server_error", "overloaded_error", "api_error", "timeout_error"})
_TASK_ERROR_TYPES = frozenset({
    "invalid_request", "invalid_request_error", "model_not_found",
    "not_found_error", "request_too_large"})
#: The words, only when the row carries neither: tight phrases, never a bare
#: "network" or "rate limit" in free text.
_SERVICE_RE = re.compile(
    r"api error:\s*(429|5\d\d)\b|\boverloaded\b|too many requests"
    r"|can.t use your claude subscription|can.t use your \w+ subscription"
    r"|can.t reach the api|could not reach the api|connection error"
    r"|econnrefused|econnreset|etimedout|enotfound|fetch failed"
    r"|socket hang up|unable to connect to (the )?api|request timed out")
_LOCAL_RE = re.compile(r"cli not found|backend_disabled|switched off")

# How far before the failed prompt's own time its error row may be stamped
# and still be that prompt's (clocks, write order).
_ERROR_SLACK_S = 2.0
# path -> ((mtime_ns, size), the facts, when cached (wall s))
_error_tail_cache: dict[str, tuple[tuple, dict | None, float]] = {}


def _tail_error(path: str) -> dict | None:
    """The transcript's broken turn's API-error row — `{"at", "words",
    "type", "status"}` — when its newest main-thread assistant row is one AND
    no prompt of the person's came after it; None otherwise or unreadable.
    Read again only when the file moved."""
    try:
        st = os.stat(path)
    except OSError:
        return None
    sig = (st.st_mtime_ns, st.st_size)
    held = _error_tail_cache.get(path)
    if held is not None and held[0] == sig:
        return held[1]
    facts: dict | None = None
    for line in reversed(session_liveness._tail_lines(path) or []):
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        if (not isinstance(obj, dict) or obj.get("isSidechain")
                or obj.get("isMeta")):
            continue
        if obj.get("type") == "user":
            message = obj.get("message")
            content = message.get("content") if isinstance(message, dict) else None
            if isinstance(content, list) and any(
                    isinstance(b, dict) and b.get("type") == "tool_result"
                    for b in content):
                continue  # a tool's answer, inside the turn
            break  # a prompt after any error row: none is this turn's
        if obj.get("type") != "assistant":
            continue
        if obj.get("isApiErrorMessage") is True:
            message = obj.get("message")
            try:
                at = schedule.parse_due(str(obj.get("timestamp") or "")).timestamp()
            except ValueError:
                at = 0.0
            status = obj.get("apiErrorStatus")
            facts = {"at": at,
                     "words": tasks_store.first_text(
                         message.get("content") if isinstance(message, dict)
                         else "") or "API error",
                     "type": str(obj.get("error") or ""),
                     "status": status if isinstance(status, int)
                     and not isinstance(status, bool) else 0}
        break
    _error_tail_cache[path] = (sig, facts, time.time())
    return facts


def prune_error_cache(older_than: float) -> None:
    """Drop cached transcript readings made before `older_than` (wall s) —
    the job's seven-day sweep (D1717)."""
    for cache in (_error_tail_cache, _resay_cache):
        for key, held in list(cache.items()):
            if held[2] < older_than:
                cache.pop(key, None)


def _error_after(session: str, asked: float) -> dict | None:
    """The session's broken turn's API-error row (`_tail_error`) when it
    belongs to the failed prompt itself — stamped after it (`asked`, the
    prompt's own time; 0: unknown, any). An older row (a limit, a refusal) a
    later run left untouched is never this failure's (D1717)."""
    path = session_liveness.transcript_path(session) if session else ""
    facts = _tail_error(path) if path else None
    if facts is None:
        return None
    if asked and facts["at"] and facts["at"] < asked - _ERROR_SLACK_S:
        return None
    return facts


def _failure(row: dict, ctx: RetryContext) -> dict:
    """What the row's failed turn said: its own API-error row
    (`_error_after`), else the scheduler entry's error — `{"words", "type",
    "status"}`, all empty when neither."""
    newest = _failed_message(row)
    try:
        asked = float(newest.get("ran_at") or newest.get("at") or 0.0)
    except (TypeError, ValueError):
        asked = 0.0
    entry = ctx.by_id.get(str(newest.get("entry_id") or "")) \
        if newest.get("entry_id") else None
    session = str(row.get("session_id") or "")
    if entry is not None:
        session = str(entry.get("claude_session_id") or entry.get("session_id")
                      or "")
        asked = tasks_store.epoch(entry.get("fired")) or asked
    facts = _error_after(session, asked)
    if facts is not None:
        return facts
    return {"words": str((entry or {}).get("error") or ""), "type": "",
            "status": 0}


def _cli_found(backend: str) -> bool:
    """Is the agent's CLI there now (its own resolver does not raise)?"""
    try:
        from fused_render.claude_agent import agent as claude_agent

        resolve = getattr(claude_agent, f"_{backend}_bin", None)
        if resolve is None:
            return True
        resolve()
        return True
    except Exception:  # noqa: BLE001 — not found, or unreadable: not fixed
        return False


def failure_kind(row: dict, ctx: RetryContext) -> str:
    """`FAIL_ACCOUNT`, `FAIL_TASK` or `FAIL_LOCAL` for a blocked row — off
    the failed turn's OWN error (D1717): the API-error row's type and status
    first, its words only when it carries neither; a run that died with no
    error row of its own is TASK. A LOCAL failure whose cause is seen fixed
    (the CLI found again; a switched-off agent is not listed eligible at all
    until it is back) reads TASK: its one retry."""
    if row.get("blocked_reason") == "usage_limit" or limit_resets_at(row):
        return FAIL_ACCOUNT
    backend = str(row.get("backend") or "claude")
    failed = _failure(row, ctx)
    words = failed["words"]
    low = words.lower()
    if _LOCAL_RE.search(low):
        if "cli not found" in low and not _cli_found(backend):
            return FAIL_LOCAL
        return FAIL_TASK
    kind, status = failed["type"], failed["status"]
    if kind in _ACCOUNT_ERROR_TYPES:
        return FAIL_ACCOUNT
    if kind in _TASK_ERROR_TYPES:
        return FAIL_TASK
    if status in (401, 403, 429) or 500 <= status <= 599:
        return FAIL_ACCOUNT
    if status:
        return FAIL_TASK
    try:
        spec = agent_registry.get(backend)
        markers = tuple(spec.account_error_markers) + tuple(spec.limit_error_markers)
    except Exception:  # noqa: BLE001 — an unknown agent: the shared words only
        markers = ()
    if (any(m in low for m in markers) or _SERVICE_RE.search(low)
            or (words and _limit_hit(words))):
        return FAIL_ACCOUNT
    return FAIL_TASK


def in_streak(record: dict, row: dict, ctx: RetryContext) -> bool:
    """Does `record` (task key -> a streak start, the job's store) hold this
    row's CURRENT blocked streak?"""
    value = record.get(str(row.get("key") or ""))
    return (isinstance(value, (int, float)) and not isinstance(value, bool)
            and value >= blocked_since(row, ctx) - 1.0)


def once_spent(row: dict, ctx: RetryContext) -> bool:
    """Has this row's one task-level automatic retry been spent on its
    current blocked streak (kept on disk: a restart grants no second)?"""
    return in_streak(ctx.once, row, ctx)


def _streak_marks(row: dict, ctx: RetryContext) -> tuple[float, float]:
    """`(the newest listed ask that is NOT a retry — its run time; 0.0 when
    every listed message is one, the oldest listed message's time)`. A retry
    is a message one of the retry roads made (`_RETRY_MARKS`) or a continue
    prompt (a comeback, a resume)."""
    oldest = 0.0
    for m in row.get("messages") or []:
        if not m.get("ran_at") and m.get("state") in _NOT_RUN_STATES:
            # Waiting, cancelled or missed: it never ran, so it starts no
            # streak (CodeRabbit #3065).
            continue
        at = float(m.get("ran_at") or m.get("at") or 0.0)
        entry = ctx.by_id.get(str(m.get("entry_id") or "")) \
            if m.get("entry_id") else None
        retry = (bool(entry) and any(k in entry for k in _RETRY_MARKS)) \
            or schedule._said(m.get("body")) in _CONTINUE_SAID
        if not retry and at:
            return at, at
        if at:
            oldest = min(oldest, at) if oldest else at
    return 0.0, oldest


def blocked_since(row: dict, ctx: RetryContext) -> float:
    """When this task's CURRENT blocked streak began (D1717) — what the seven
    days are counted from, never `last_active`, which every failed retry
    moves. The stored first sighting (`auto_retry` writes it, so it outlives
    restarts and a retry chain longer than the listing's window), unless the
    person has asked something new since; with nothing stored, the newest ask
    that is not a retry, else the oldest listed message, else `last_active`."""
    person, oldest = _streak_marks(row, ctx)
    stored = ctx.since.get(str(row.get("key") or ""))
    if isinstance(stored, (int, float)) and not isinstance(stored, bool) \
            and stored > 0 and not person > stored + 1.0:
        return float(stored)
    return person or oldest or float(row.get("last_active") or 0.0)


def _resend_road(row: dict, entry_id: str, ctx: RetryContext) -> tuple[str, str]:
    """The resend road for this entry, or none. Only an entry whose run
    learned THIS row's session: `_resend` continues that conversation. One
    that never got a session (an error before the CLI minted one) would make a
    NEW conversation and leave this row blocked, so it is asked again at most
    once — never when any re-ask of it exists, by a press or a pass, and never
    when it is itself a re-ask (no chain of new conversations)."""
    entry = ctx.by_id.get(entry_id)
    if entry is None:
        return "", ""
    learned = str(entry.get("claude_session_id") or "")
    if learned:
        same = learned == str(row.get("session_id") or "")
        return ("resend", entry_id) if same else ("", "")
    if entry_id in ctx.reasked or entry.get("resent_from"):
        return "", ""
    if entry.get("session_id"):
        # A follow-up that NAMED a conversation and failed before its run
        # learned one: `resend` copies only the learned id, so its re-ask
        # would open a new conversation and leave this one blocked
        # (CodeRabbit #3065). Its Retry button stays the way.
        return "", ""
    return "resend", entry_id


def limit_resets_at(row: dict) -> float:
    """When the usage limit the row's newest message ended on reopens (the
    CLI's own `resetsAt`), past the reset too; 0.0 when that message did not
    end on the limit or the limit named no time (D1717)."""
    try:
        return float(_failed_message(row).get("limit_resets_at") or 0.0)
    except (TypeError, ValueError, AttributeError):
        return 0.0


def auto_retry_road(row: dict, now: float,
                    ctx: RetryContext | None = None) -> tuple[str, str]:
    """`(road, ref)` the background job retries this row by (`_retry_road`),
    or `("", "")` — also for a failure a retry cannot start past
    (`FAIL_LOCAL`) and a task-level one whose one retry is spent
    (`once_spent`, D1717)."""
    ctx = ctx if ctx is not None else retry_context()
    road, ref = _retry_road(row, now, ctx)
    if not road:
        return "", ""
    if in_streak(ctx.declined, row, ctx):
        # A person cancelled one of the job's re-asks of this streak: they
        # declined, and the job never asks again until a new streak (D1717).
        return "", ""
    kind = failure_kind(row, ctx)
    if kind == FAIL_LOCAL or (kind == FAIL_TASK and once_spent(row, ctx)):
        return "", ""
    if road == "resay" and not _resay_readable(
            session_liveness.transcript_path(str(row.get("session_id") or "")),
            ref):
        # Nothing the job could say: never promised, never attempted.
        return "", ""
    return road, ref


# (path, anchor) -> ((mtime_ns, size), readable, when cached (wall s))
_resay_cache: dict[tuple[str, str], tuple[tuple, bool, float]] = {}


def _resay_readable(path: str, anchor: str) -> bool:
    """Has `resay_words` something to say for this prompt — read again only
    when the transcript moved (every listing build asks)."""
    try:
        st = os.stat(path) if path else None
    except OSError:
        st = None
    if st is None:
        return False
    sig = (st.st_mtime_ns, st.st_size)
    held = _resay_cache.get((path, anchor))
    if held is not None and held[0] == sig:
        return held[1]
    readable = resay_words(path, anchor) is not None
    _resay_cache[(path, anchor)] = (sig, readable, time.time())
    return readable


def job_permission(row: dict, ctx: RetryContext | None = None) -> str:
    """The permission mode a background retry of this row runs in (D1717):
    the chat's OWN — the Approvals pill it recorded
    (`tasks_store.session_permission`), else the mode of the message that
    started the conversation — else "prompt", never lifted to the
    scheduler's "auto" by a retry nobody pressed; and never above the
    scheduler's default either way."""
    session = str(row.get("session_id") or "")
    mode = tasks_store.session_permission(tasks_store.settings_state(),
                                          session) if session else ""
    if not mode and session and ctx is not None:
        mode = next((str(e.get("permission_mode") or "")
                     for e in ctx.by_id.values()
                     if str(e.get("claude_session_id") or "") == session
                     and not e.get("session_id") and not e.get("follow_of")
                     and not any(k in e for k in _RETRY_MARKS)), "")
    return schedule.least_permissive(mode or "prompt",
                                     schedule._SCHEDULED_PERMISSION_MODE)


def _retry_road(row: dict, now: float,
                ctx: RetryContext | None = None) -> tuple[str, str]:
    """`(road, ref)`: how the background job retries this listing row —
    the road its Retry button takes (D1716) — or `("", "")` when it does not.

      * `("limit", "")`: paused on the usage limit — `limit_retry`, Retry now;
      * `("resend", <entry>)`: a scheduled message's run broke — `schedule.resend`
        (`_resend_road` says which entries);
      * `("resay", <anchor>)`: a typed message's run broke — `schedule.resay`
        with `resay_words` read off the transcript by the prompt's uuid.

    Only a BLOCKED row (never running, waiting on a card, queued, done or
    archived) of an enabled agent whose blocked streak began at most
    `AUTO_RETRY_MAX_AGE_S` ago (`blocked_since`). A failed row with a message
    still waiting (`next_run`) is left to it; a limited row's comeback booked
    for later does not stop it (Retry now leaves the comeback where it is),
    one already due does. The re-run reads the same messages `rerunAction`
    (tasks-lib) does, newest first."""
    resets = limit_resets_at(row)
    # A LIMIT PAST ITS RESET, STILL UNANSWERED, reads `done` (the chat stops
    # drawing the limit row then, `_limit_resolved`) yet is the job's to send
    # at that time (D1717): the transcript still ends on the limit.
    if row.get("status") != "blocked" and not (
            row.get("status") == "done" and resets and now >= resets):
        return "", ""
    ctx = ctx if ctx is not None else retry_context()
    if ctx.backends is not None \
            and str(row.get("backend") or "claude") not in ctx.backends:
        return "", ""
    if now - blocked_since(row, ctx) > AUTO_RETRY_MAX_AGE_S:
        return "", ""
    messages = row.get("messages") or []
    if any(m.get("state") == schedule.SENDING for m in messages):
        return "", ""
    reason = str(row.get("blocked_reason") or "")
    next_run = float(row.get("next_run") or 0.0)
    if reason == "usage_limit" or resets:
        if not row.get("session_id") or (next_run and next_run <= now):
            return "", ""
        return "limit", ""
    if reason not in ("failed", "") or next_run:
        return "", ""
    for m in messages:
        state = m.get("state")
        if state in (schedule.PENDING, schedule.SENDING):
            continue
        if m.get("entry_id"):
            if state in (schedule.SENT, schedule.ERROR):
                return _resend_road(row, str(m["entry_id"]), ctx)
            continue
        if (m.get("kind") == "chat" and m.get("anchor")
                and str(m.get("body") or "").strip()
                and row.get("session_id")
                and (row.get("target") or row.get("project"))):
            return "resay", str(m["anchor"])
    return "", ""


@router.post("/api/tasks/limit/retry")
def api_limit_retry(body: dict = Body(...),
                    x_fused: str | None = Header(default=None)):
    """RETRY NOW on a conversation the plan's usage limit paused (Akshil,
    2026-11-23: "add retry / force start when I have a message queued because
    I hit my session limit — I can switch Claude accounts and then the wait is
    gone"). `{key, model?, effort?}` → `{"ok", "entry", "note", "queued",
    "comeback"}`.

    Sends a message NOW, into the same session, and leaves the booked comeback
    in place: `schedule.retry_after_limit` says why that is what keeps one
    comeback whichever way the retry goes. `note` is the scheduler's sentence
    when the message could not go this second (a turn is still closing, the
    folder is held — `queued`) and "" when it went.

    WHAT GOES, ON WHICH MODEL (D1707): the reader's own words again when the
    limit stopped their prompt before Claude said anything
    (`_limit_resend_words`), else the continue prompt; on the press's `model`
    / `effort`, else the task row's (`_row_settings`), else the comeback's.

    A conversation with no comeback booked may still be retried, but only one
    the transcript says the limit stopped (`_scan`'s newest prompt): into any
    other chat this would be a message nobody wrote. A SECOND PRESS — the
    retry (or the chat's own "send it again") already going out, or the run
    still going — is a 200 "already retrying", never an error.

    404 for no such task, 409 for one that is not paused on the limit, 400 for
    a body without a key or a key with no conversation behind it yet."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    key = str(body.get("key") or body.get("session_id") or "").strip()
    if not key:
        return _error("key: required", status=400)
    return limit_retry(key, body)


def limit_retry(key: str, body: dict, tasks: dict[str, dict] | None = None, *,
                message: str = "", permission_mode: str = "",
                auto: bool = False):
    """`api_limit_retry` past its guard: the 200 payload, or the error
    response. ONE ROAD for the press and the background job (D1716, D1717):
    `auto_retry` calls this with `{"key": key}`, so a job's retry runs on the
    row's model, effort and agent and joins a press exactly as a second press
    would. `tasks`: a `_collect()` the caller already made (one per job pass,
    not one per retry); else one is made here. `message` / `permission_mode`
    / `auto`: the job's (its later probes say the resume prompt; the chat's
    own mode; its mark) — a press names none of them."""
    if tasks_store.pending_entry(key):
        return _error("this task has no conversation to continue yet",
                      status=400)
    session = key
    target = backend = ""
    # A key the press CARRIES is used as given, "" included ("Switch to
    # <Model>" drops an effort the new model does not take); only an ABSENT
    # key falls back to the task row, then the comeback (D1707).
    model = str(body.get("model") or "").strip() if "model" in body else None
    effort = str(body.get("effort") or "").strip() if "effort" in body else None
    pressed = {k: v for k, v in (("model", model), ("effort", effort))
               if v is not None}
    comeback = bool(schedule.pending_comebacks(session))
    task = (_collect() if tasks is None else tasks).get(key)
    if task is None and not comeback:
        return _error(f"no task with key {key!r}", status=404)
    rec = None
    if task is not None and task["path"]:
        # One transcript, on a press: read again while its record is an
        # adopted one (`_adopted`), so the limit it is judged on is this
        # derivation's reading.
        rec = _rescan(task["path"]) if _adopted(task) else _scan(task["path"])
    newest = rec["tail"][-1] if rec and rec["tail"] else None
    # ON THE RAW ROW, not `_prompt_fate` (D1716): past the reset that turns
    # False, yet a transcript still ending on the limit with no reply after it
    # (a weekly limit, a cancelled comeback) is exactly what Retry now is for.
    limited = bool(newest is not None and newest.get("failed")
                   and newest.get("limit"))
    if task is not None:
        _place(task)
        # THE CHAT'S MODEL (D1707): a retry with none spawned on the CLI's
        # default — Haiku under a chat on Fable.
        # An EMPTY row value is no value: None still lets the scheduler fall
        # back to the booked comeback's.
        row_model, row_effort = _row_settings(task, tasks_store.settings_state())
        model = (row_model or None) if model is None else model
        effort = (row_effort or None) if effort is None else effort
    if not comeback:
        if not limited:
            # A SECOND PRESS, or one after the chat's own "send it again":
            # that send is the answer (D1707). Only a chat with nothing going
            # and no limit to retry is refused.
            going = schedule.retry_in_flight(session, resay=True)
            if going is not None and going.get("state") == schedule.PENDING:
                if pressed:
                    # This press's model and effort, onto the retry still
                    # waiting — never onto one the scheduler has claimed.
                    schedule._set_if_pending(str(going.get("id") or ""),
                                             **pressed)
                outcome = schedule.run_now(str(going.get("id") or ""),
                                           after_limit=True)
                tasks_watch.notify({key})
                return {"ok": True, "entry": outcome.get("entry") or going,
                        "note": str(outcome.get("reason") or "")
                        if not outcome.get("ok") else "",
                        "queued": bool(outcome.get("queued")),
                        "comeback": ""}
            if going is not None:
                # A retry that has already been answered needs no sentence.
                done = bool(going.get("turn"))
                # …and no entry to wait on: its turn has been and gone.
                return {"ok": True, "entry": None if done else going,
                        "note": "" if done else
                        "already retrying — the continue is running now",
                        "queued": False, "comeback": ""}
            if schedule._run_live(
                    session, str(task.get("target") or task.get("project") or "")):
                # A run going that is no retry (the chat's own turn): it is
                # the answer, and "already retrying" would be untrue (D1716).
                return {"ok": True, "entry": None, "note": "",
                        "queued": False, "comeback": ""}
            return _error("This task is not paused on the usage limit",
                          status=409)
        target = str(task.get("target") or task.get("project") or "")
        backend = _row_backend(task, tasks_store.settings_state())
    message = message or (_limit_resend_words(task["path"])
                          if limited and task is not None else "")
    try:
        result = schedule.retry_after_limit(session, target=target,
                                            backend=backend, model=model,
                                            effort=effort, message=message,
                                            permission_mode=permission_mode,
                                            auto=auto)
    except schedule.BackendRefused as exc:
        return JSONResponse(exc.body, status_code=400)
    except ValueError as exc:
        return _error(str(exc), status=400)
    if not result["ok"]:
        return _error(result["reason"],
                      status=404 if not result["found"] else 409)
    tasks_watch.notify({key})
    return {"ok": True, "entry": result["entry"], "note": result["reason"],
            "queued": result["queued"], "comeback": result["comeback"]}


@router.post("/api/tasks/queue/force")
def api_queue_force(body: dict = Body(...),
                    x_fused: str | None = Header(default=None)):
    """Run this WAITING message RIGHT NOW, beside whatever owns the folder.

    **IT IS THE FLAG-OFF BEHAVIOUR, FOR ONE MESSAGE** (Akshil, 2026-09-21).
    Skip next door is a statement about the ORDER of the line and leaves the
    queue deciding WHEN the turn goes; this is the user saying the line is not
    what they want for this one message. So the manager never owns it: the item
    leaves its line and the message is dispatched exactly as it would have been
    with `project_queue_enabled` off — two processes in one tree, which is what
    main has always done and what this pref exists to stop doing BY DEFAULT.

    **IT NEVER INTERRUPTS THE OWNER.** Nothing in this app takes a folder off a
    live process and this is not the exception: the holder keeps the folder and
    keeps running. "Force" is a statement about the QUEUE, never about the other
    run.

    **EVERY WAITING ROW GETS IT, INCLUDING #1.** "Next" and "now" are different
    promises — the task at the head of a line is still waiting on a turn that
    may have an hour left in it — so this is offered wherever a message is
    queued, unlike `skip`, which has nothing to say at position 1.

    `{entry_id}` OR `{key}`, resolved the way skip resolves them: a queued new
    chat is filed under `pending:<leader entry>` until its leader's run mints a
    session and the whole row then REKEYS, so the entry id is the only name a
    chip painted a second ago can safely hold (see `api_queue_skip`).

    **AND IT IS THE TASK'S FOR EVER, NOT THE MESSAGE'S** (Akshil, 2026-09-21:
    "once a task is force-started it never enters the queue again — no matter
    if it is blocked or has multiple messages"). The conversation is marked
    forced (`queue_manager.mark_forced`) under every name it answers to BEFORE
    anything is dispatched, and from then on the admission answers `run: true`,
    the run gate lets its sends through, its card decisions go straight to the
    agent and `reconcile` keeps its messages out of every line. Its remaining
    waiting messages leave the line with it and are dispatched, in order, by
    the scheduler's own tick — the flag-off branch (`schedule._tick_queued`),
    which is where this verb has always sent one message.

    Three answers, all of them 200:

    * `{"ok": true, "started": true, "run_id", "session_id"}` — it went.
    * `{"ok": true, "started": false, "reason": "already started"}` — there was
      nothing left to dispatch by the time this call reached the entry: it was
      cancelled, or the pump claimed it in the window. A 200, because the thing
      the user asked for either happened without them or is no longer theirs to
      ask for, and the next listing says which.
    * `{"ok": true, "started": false, "reason": <the scheduler's sentence>}` for
      a conversation that cannot take the message YET (`schedule.SpawnBusy` — a
      send already in flight, a live turn the user is typing into). **NOTHING
      GOES BACK IN THE LINE** (Bugbot, 2026-09-21): the task is forced, its
      entries are still `pending` in the store, and the next tick sends them
      down the same flag-off road. A 409 that re-enqueued would have been this
      verb undoing itself and handing the user back a place in a line they had
      just left.

    **A TASK WHOSE ONLY WAITING THING IS AN ANSWER** is not a message to
    dispatch — it is a held card decision, and "run it now" means DELIVER it,
    which is the same flag-off road (`_queue_deliver` → `agent._decide`, every
    rule applied against the run as it now is). The task owns nothing here, so
    `remove` only clears its line and its answers. A task that has BOTH is
    delivered AND dispatched, the decision first: `forget_entry` drops a task's
    held answers once it stands nowhere, so reading them after the entries had
    gone would have lost them (Bugbot, 2026-09-21).
    """
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard

    key = str(body.get("key") or "").strip()
    named = str(body.get("entry_id") or "").strip()
    if not key and not named:
        return _error("key or entry_id: required", status=400)
    if not project_queue.enabled():
        return _error("project queue is off", status=409)
    if not key:
        by_id = _by_entry_id()
        entry = by_id.get(named)
        if entry is None:
            return _error(
                f"entry_id: no scheduled message with id {named!r}",
                status=404)
        key = _entry_key(entry, by_id)

    tasks = _collect()
    task = tasks.get(key)
    if task is None:
        return _error(f"no task with key {key!r}", status=404)

    manager = queue_manager.get()
    # THE MESSAGE THIS TASK IS WAITING TO SEND, asked of the store the way the
    # pump asks it (`_queue_spawn`): whichever of the task's due messages is
    # OLDEST, and not whichever one the body happened to name. Message order in
    # a conversation is the conversation, and a force that sent the named one
    # would run the second thing typed before the first.
    entry_id = _oldest_due_entry(key)
    # …AND THE DECISION IT MAY ALSO BE OWED — the other kind of waiting a line
    # holds. Read BEFORE anything is forgotten, because `forget_entry` drops a
    # task's held answers the moment it stands nowhere (`_forget_answers`), and
    # a force that took a task's entries out of the line first would throw the
    # user's answer away with them (review, 2026-09-21).
    answers = manager.held_answers(key)
    if not entry_id and not answers:
        # A LIVE RUN WITH NOTHING WAITING is a row the client painted stale
        # (`positions` no longer lists a resume marker, but a lap can be
        # behind) or a task that is simply working — or parked on a card
        # (`holds_live` counts those too), hence "live" and not "running".
        # 409 — the queue's "not now" status — so the row's note reads as
        # "wait", like a turn already open does (ScheduleTaskViews `force`).
        if manager.holds_live(key):
            return _error("This task is live — nothing is waiting to start",
                          status=409)
        return _error("nothing waiting to start", status=400)

    entry: dict = {}
    folder = ""
    if entry_id:
        # The message's folder — read off the ENTRY and never off the key, the
        # same rule everything else in this router files a waiting message
        # under (`_queue_pending_due`). Read from the LIVE store first —
        # `_oldest_due_entry` just read it, and an entry created between
        # `_collect()` above and that read is in the store but not in the
        # snapshot; the snapshot is the fallback. A message with no folder is
        # not one this verb can be about, and it is refused before anything
        # moves.
        entry = _by_entry_id().get(entry_id) or next(
            (row for row in task["entries"]
             if str(row.get("id") or "") == entry_id), {})
        folder = project_queue.queue_key(str(entry.get("target") or ""))
        if not folder:
            return _error("nothing waiting to start", status=400)

    # EVERY MESSAGE THIS TASK HAS WAITING, not just the one about to go: the
    # force is a statement about the CONVERSATION ("once a task is
    # force-started it never enters the queue again — no matter if it is
    # blocked or has multiple messages", Akshil 2026-09-21), so the whole task
    # leaves the line and the tick dispatches what is left, in order, into the
    # same session (`schedule._tick_queued`'s forced branch).
    # DUE, like every other read of a line (`_queue_pending_due`): a message
    # scheduled for next week is waiting on a CLOCK rather than on a folder, it
    # stands in no line, and forcing the queue off a task must not quietly
    # bring its future work forward. When its time comes the task is forced
    # under its session anyway, so it too skips the line.
    now = time.time()
    pending_ids = []
    for row in task.get("entries") or []:
        entry_at = _queue_at(row)
        if (str(row.get("state") or "") == schedule.PENDING
                and str(row.get("id") or "") and entry_at and entry_at <= now):
            pending_ids.append(str(row.get("id")))
    if entry_id and entry_id not in pending_ids:
        pending_ids.append(entry_id)

    # MARKED BEFORE THE DISPATCH, under every name this chat answers to — the
    # row's key and each waiting message's own `pending:` key. The dispatch
    # below mints a session, and the two doors this send is about to walk
    # through (`api_queue_admit`, `claude_agent/gate._folder_busy`) ask under
    # whichever name they happen to hold; the session and the run are added the
    # moment they exist, below.
    pending_keys = [tasks_store.pending_key(i) for i in pending_ids]
    # WAS THIS CHAT ALREADY FORCED before this press? Decides what a press that
    # starts nothing does to the mark below (Bugbot ×2, 2026-09-21).
    was_forced = bool(manager.is_forced(key, *pending_keys))
    manager.mark_forced(key, *pending_keys)

    # THE HELD DECISION GOES NOW. A forced task holds nothing, so an answer
    # that was parked for this conversation is replayed the flag-off way
    # (`_queue_deliver` -> `agent._decide`, every rule applied against the run
    # as it now is) before its entries move.
    for answer in answers:
        _queue_deliver(answer)

    if not entry_id:
        # Nothing to dispatch: the decision WAS the waiting thing. The task
        # owns nothing here, so this only clears its line and its answers.
        manager.remove(key)
        tasks_watch.notify({key})
        return {"ok": True, "started": True, "delivered": len(answers)}

    # OUT OF THE LINE, and BY ENTRY: `remove` would also release the folder
    # when this task happens to own it — a user forcing the second thing they
    # typed would take the turn that is running away from themselves — and this
    # verb touches no owner at all. Everybody behind it shifts up, because the
    # folder's line really is that many messages shorter now.
    for pending_id in pending_ids:
        manager.forget_entry(pending_id)
    try:
        started = schedule.dispatch_entry(entry_id)
    except schedule.SpawnBusy as exc:
        # NOT YET — and NOTHING GOES BACK IN THE LINE (Bugbot, 2026-09-21).
        # Re-enqueueing here used to be what kept the message safe; with the
        # task forced it would be the one thing that undoes the force, and the
        # message needs no rescuing: its entry is still `pending` in the
        # scheduler's store, `reconcile` leaves a forced task out of every line
        # and the next tick dispatches it down the flag-off road. So this is a
        # 200 that says what the scheduler said, not a refusal that moves the
        # user's place.
        tasks_watch.notify({key})
        return {"ok": True, "started": False, "reason": str(exc),
                "delivered": len(answers)}
    if started is None:
        # Cancelled in the window, or the pump got there first. Nothing was
        # force-started, so the mark THIS press wrote comes off again — a
        # permanent bypass for a press that did nothing would spawn the chat's
        # NEXT message beside another task's live turn. But a chat that was
        # forced BEFORE this press keeps its mark: a retry, a second surface,
        # or a double-click must not undo the press that did start something
        # (review + Bugbot, 2026-09-21).
        forget = getattr(manager, "forget_forced", None)
        if forget is not None and not was_forced:
            forget(key, *pending_keys)
        tasks_watch.notify({key})
        return {"ok": True, "started": False, "reason": "already started"}

    session_id = str(started.get("session_id") or "")
    run_id = str(started.get("run_id") or "")
    # THE NAMES THE DISPATCH JUST MINTED, added to the forced set: a queued new
    # chat is `pending:<entry>` until this moment and its session a moment
    # later, and the doors its next message walks through know it by the new
    # name alone.
    manager.mark_forced(session_id, run_id)
    if session_id:
        # A TURN JUST BEGAN and nothing else knows it yet — the same mark the
        # pump's spawn site writes for the same reason (`_queue_spawn`): a stale
        # `turn_ended` stamp would draw this row as done while it ran.
        try:
            tasks_watch.mark_running(session_id)
        except Exception:  # noqa: BLE001 — a missed mark is the old behaviour
            logger.debug("could not mark %s running", session_id, exc_info=True)
    # THE ROW, AND THE ROW IT IS ABOUT TO BECOME: a queued new chat is filed
    # under `pending:<entry>` until this dispatch mints a session, and a page
    # long-polling the old key would not hear about the new one.
    tasks_watch.notify({key, session_id} - {""})
    return {"ok": True, "started": True, "run_id": run_id,
            "session_id": session_id}


def _already_decided(agent, run_dir: str, request_id: str) -> bool:
    """Is this card's answer already on disk?

    THE SECOND TAB (round-3 review, 2026-09-12). `_write_decision` is a
    first-writer-wins latch and `queue_manager.card_answered` is another one,
    but they latch in different places: a card answered in one window and then answered again in a
    stale second window would have its second answer HELD — parked against a
    question that has a verdict, to be replayed into a run that has already
    moved on, and reported to that tab as "Answer queued" when the truth is
    "somebody already answered this". Passing it through instead costs nothing
    and reports the truth: `agent._decide` reads the existing decision and hands
    back the verdict that won, which is what the card should be showing.

    Best-effort by construction — a perm dir that cannot be read answers False,
    which is the ordinary road and where every rule about the run is applied
    anyway."""
    try:
        path = os.path.join(agent._perm_dir(run_dir), request_id + ".res.json")
        return os.path.exists(path)
    except Exception:  # noqa: BLE001 — an unreadable run is the ordinary road
        return False


@router.post("/api/tasks/queue/decide")
def api_queue_decide(body: dict = Body(...),
                     x_fused: str | None = Header(default=None)):
    """Answer a parked run's card — through the queue.

    The same body the chat's own `decide` action takes, plus the `session_id` and
    `project` this needs to find the line. Two answers:

    * `{"held": false, ...}` — the decision went STRAIGHT THROUGH to
      `agent._decide` and the rest of the object is its ordinary result. This is
      what happens with the flag off, when the folder is free (or held by this
      very session), and when the run is already dead — a dead run's answer is
      recorded as `expired` by `_decide` itself, and holding it would park a
      decision for a process that can never read it.
    * `{"held": true, ...}` — the folder is busy with ANOTHER task, so the answer
      is stored in the manager's index and delivered when the folder frees.
      Nothing is written to the run's perm directory yet, which is the point: a
      parked run given its answer now would wake up and start editing a working
      tree another task owns — the exact collision the feature exists to
      prevent, arriving through the one door that is not a message.

    **WHICH OF THE TWO IS THE MANAGER'S ANSWER, NOT THIS ENDPOINT'S** (PR 2,
    2026-09-17). `card_answered` is one call under one lock: it knows who owns
    the folder, so "free, or this very task" and "somebody else has it" are
    decided where the owner is recorded rather than re-derived here against a
    scan that may already have moved. Held also puts the task at index 0,
    promoted — an answered card is the very next thing its folder does, until a
    later Run next says otherwise.

    **WHAT IS HELD IS THE ARGUMENTS, NOT A DECISION PAYLOAD** (deviation from the
    design doc, 2026-09-12, and noted there for the deliverer). The obvious store
    is the dict `_decide` would have written, and it is wrong: building it means
    re-implementing every rule in `_decide` — the narrow-never-widen scope
    downgrade, the mode switch, the keep-planning message, the answer validation
    against the parked request's own questions — in a second place, where they
    would drift. Worse, those rules read the LIVE run (`_alive`, the request
    file), and the answer is being made now and applied later: a scope computed
    against today's card and written after the run moved on would be a grant
    nobody checked. So `payload` is `{"raw": {...the decide arguments...}}` and
    the deliverer calls `agent._decide(**raw)` at delivery time, when every one of
    those rules is evaluated against the run as it then is (`_queue_deliver`).
    The first-writer-wins latch on disk (`_write_decision`) is unchanged.

    Position is 1 in the ordinary case — a held answer goes to the head of its
    folder's line — but it is READ BACK rather than promised: a Run next pressed
    on something else in the same second outranks it (rule 5, 2026-09-16), and
    the number the card prints has to be the one the row is about to print.

    **THE TWO IDS ARE CHECKED BEFORE ANYTHING IS STORED** (round-2 review,
    2026-09-12). Both become a path, and not here: the run id is joined onto
    `agent.RUNS` and the request id is joined with `.res.json` under the perm
    directory — by the pump that delivers the answer, minutes later and with
    nothing left to say where the string came from. `agent._decide` has always
    refused them (`_bad_id`), so the straight-through arm was covered; the HELD
    arm writes them into the index first and lets the rule be applied by whoever
    reads it back. So the rule is applied here, to both arms.

    **A CARD THAT ALREADY HAS A VERDICT IS DELIVERED, NEVER HELD.** See
    `_already_decided`: holding a second answer to a question that is already
    answered parks a decision nothing will ever act on and tells the tab that
    sent it that it is next in line.

    **A RUN WITH NO SESSION IS DELIVERED, NEVER HELD.** A held record is keyed
    by `session_id` — it is how the delivery finds the row, how the chip finds
    the position and how Skip recognises the head of the line — so an empty one
    parks a decision no view can reach and rings `notify(None)`, which wakes
    every poller about nothing. A run with no session cannot be queued behind
    anything anyway, and delivering it now is the honest fallback: the decision
    goes where the user meant it to go.
    """
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard

    run_id = str(body.get("run_id") or "")
    request_id = str(body.get("request_id") or "")
    if project_queue.bad_id(run_id) or project_queue.bad_id(request_id):
        return _error("run_id and request_id: required, and neither may be a "
                      "path — no leading dot, no separator", status=400)
    raw = {"run_id": run_id, "request_id": request_id,
           "decision": str(body.get("decision") or ""),
           "scope": str(body.get("scope") or ""),
           "mode": str(body.get("mode") or ""),
           "answers": str(body.get("answers") or ""),
           "note": str(body.get("note") or ""),
           "custom": str(body.get("custom") or "")}

    agent = project_queue.agent_module()
    if agent is None:
        # No agent module, no cards and no runs: there is nothing this could
        # decide and nothing it could hold. The chat's own error, not a 500.
        return _error("the claude agent is not available", status=503)

    session_id = str(body.get("session_id") or "")
    run_dir = os.path.join(str(getattr(agent, "RUNS", "")), run_id)
    # THE THREE REASONS TO DELIVER THAT ARE NOT ABOUT THE FOLDER, asked before
    # the manager is: the flag is off, the run has no session to file an answer
    # under, the process is dead (a dead run's answer is recorded as `expired`
    # by `_decide` itself), or the card already has a verdict from another tab.
    # None of them is a question about who owns a working tree.
    if (not project_queue.enabled()
            or not session_id
            or not project_queue.run_alive(agent, run_dir)
            or _already_decided(agent, run_dir, request_id)):
        return {"held": False, **agent._decide(**raw)}

    # …AND THE FOURTH: THIS CONVERSATION LEFT THE QUEUE (`mark_forced`). A
    # forced task runs beside whatever owns the folder by the user's own
    # instruction, so holding its card decision would park an answer for a
    # process that is running right now and waiting for it — the queue taking
    # back, through the one door that is not a message, the thing Force start
    # gave.
    if queue_manager.get().is_forced(session_id, run_id):
        return {"held": False, **agent._decide(**raw)}

    # …and the one that is. `card_answered` stores nothing when the folder is
    # free or is this very task's — a card raised by a run that has not
    # published its session yet is still that chat's own run, and holding its
    # answer would park a decision behind the very process it unblocks.
    held = queue_manager.get().card_answered(session_id, run_id, request_id, raw)
    if not held.get("held"):
        return {"held": False, **agent._decide(**raw)}

    tasks_watch.notify({session_id})
    place = _queue_place(session_id)
    return {"held": True,
            # The manager's number where the read cannot see one: the pump may
            # have delivered this answer inside `card_answered` itself, which
            # leaves the task owning its folder and standing in no line.
            "position": place["position"] or int(held.get("position") or 1),
            "ahead": place["ahead"],
            "ahead_title": place["ahead_title"],
            "ahead_key": place["ahead_key"]}



# ---- the page-side `fused.tasks` API ------------------------------------------
#
# A page (not the shell) creating, following up and stopping Claude tasks. Every
# one of these is the shell's own path reached from a new door, never a second
# spawn path: create is the New task form's `schedule.create` + `run_now`, send
# is the chat's inbox hand-off to a live host (`agent._send`) or, with no host, a
# stored follow-up the scheduler sends like any other (`run_now`, which owns the
# project queue's claim and release), and cancel is the Stop button's `_cancel`.
# `origin="page"` on everything a page stores, stated by the endpoint rather
# than taken from the body — the same rule `api_queue_admit` applies to "chat".

# The page API's three words -> the scheduler's spelling. "default" is the
# template's strict mode, which the scheduler calls "prompt".
_PAGE_PERMISSION_MODES = {"default": "prompt", "auto": "auto", "plan": "plan"}


def _page_due(value):
    """`(when, immediate, None)` for a create body's `due`, or `(.., .., error)`.
    Absent is now (and `immediate`, so the calendar draws no chip for it); an
    ISO string is `schedule.parse_due`'s; a number is epoch MILLISECONDS."""
    if value is None or value == "":
        return schedule._now(), True, None
    if isinstance(value, bool):
        return None, None, _error("due: expected an ISO timestamp or epoch ms",
                                  status=400)
    if isinstance(value, (int, float)):
        try:
            return (datetime.fromtimestamp(value / 1000.0, tz=timezone.utc),
                    None, None)
        except (OverflowError, OSError, ValueError):
            return None, None, _error("due: epoch ms out of range", status=400)
    try:
        return schedule.parse_due(value), None, None
    except ValueError as exc:
        return None, None, _error(str(exc), status=400)


def _opt_str(body: dict, field: str):
    """`(value, None)` for an optional string field, "" when absent."""
    value = body.get(field)
    if value is None:
        return "", None
    if not isinstance(value, str):
        return "", _error(f"{field}: expected a string", status=400)
    return value.strip(), None


#: A bot id: bots/bot.py mints `uuid4().hex[:8]`, but a bot is any data-dir
#: folder holding a bot.json (bots/store.py `list_ids`), so the shape is "a
#: folder name", not eight hex — only a label with spaces or a path is refused.
_BOT_ID_RE = re.compile(r"[A-Za-z0-9_.-]{1,64}")


_UI_VIEWS = ("list", "board", "cards", "calendar")


@router.get("/api/tasks/ui")
def api_tasks_ui(view: str = Query("list"), task: str = Query(""),
                 scope: str = Query("app"),
                 x_fused_page: str | None = Header(default=None)):
    """The URL of the shell's Tasks UI, shaped for an `<iframe>` in an app page:
    `?view=list|board|cards|calendar&task=<key>&scope=app|all` ->
    `{url: "/tasks?embed=1[&project=<dir>][&view=..][&peek=<key>]"}`.

    Built HERE and not in runtime.js so the page never learns or guesses its
    app folder: `scope=app` resolves it from `X-Fused-Page` exactly as the
    listing does (`_page_scope`), and the shell's own param names (`embed`,
    `project`, `view`, `peek`) stay in one place per side. `embed=1` is the
    shell's chrome-less mode (no sidebar, docks or breadcrumb); `peek` opens
    one task's detail with its chat beside the list, and takes the same key
    the listing hands out (`pending:<entry>` before the session exists). GET
    with no side effect, so no `X-Fused` guard — the answer is a relative URL."""
    view = (view or "list").strip()
    if view not in _UI_VIEWS:
        return _error(f"view: expected one of {', '.join(_UI_VIEWS)}, got {view!r}",
                      status=400)
    if scope not in ("app", "all"):
        return _error(f"scope: expected 'app' or 'all', got {scope!r}", status=400)
    params: list[tuple[str, str]] = [("embed", "1")]
    if scope == "app":
        _page, app_dir, _entry = _page_scope(x_fused_page)
        if not app_dir:
            return _error("scope=app needs an X-Fused-Page header naming "
                          "an absolute page path", status=400)
        params.append(("project", app_dir))
    # ALWAYS written, "list" included: a bare `/tasks` falls back to the
    # shell's remembered view (`fused-render:scheduled-view`), so leaving the
    # default out would open whatever board or calendar was used last. The
    # URL outranks that memory; the page asked for a view, so name it.
    params.append(("view", view))
    task = (task or "").strip()
    if task:
        params.append(("peek", task))
    return {"url": "/tasks?" + urlencode(params)}


@router.get("/api/tasks/queue")
def api_queue_read():
    """THE PROJECT QUEUE'S SWITCH, read from the Task API — `{"enabled": bool}`.

    One folder, one task in progress, everything else waits (`shell/prefs.py`
    `project_queue_enabled`). The same fact `/api/prefs` carries under
    `queue.enabled`; answered here so a page that drives tasks does not have to
    read the whole preferences record to learn whether `send` can come back
    `{queued: true}` (Akshil, 2026-10-04)."""
    return {"enabled": project_queue.enabled()}


@router.post("/api/tasks/queue")
def api_queue_write(body: dict = Body(...),
                    x_fused: str | None = Header(default=None)):
    """Turn the project queue on or off — `{"enabled": bool}` -> the same.

    Writes the ONE preference `/api/prefs` writes for `project_queue_enabled`,
    through the same writer, so the Preferences page and this door never
    disagree. Off, every path behaves as it did before the queue existed: chat
    sends spawn, run-now runs, no row ever reads `queued`. Tasks already
    standing in a line are left to the manager's own reconcile, which empties
    on the next listing with the flag off. Guarded like every other write."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    enabled = body.get("enabled")
    if not isinstance(enabled, bool):
        return _error("enabled: expected true or false", status=400)
    shell_prefs.write_pref("project_queue_enabled", enabled)
    return {"enabled": project_queue.enabled()}


def _backend_refusal(backend: str):
    """The request-level gate on `backend` (D17, invariant 10): an unknown id
    is a 400 naming the choices; a known one the user switched off is a 400
    with the registry's own body, so the page can say which toggle to flip.
    "" passes — it is "the default", which the registry resolves at spawn."""
    if not backend:
        return None
    if not agent_registry.is_known(backend):
        return _error("backend: expected one of "
                      + ", ".join(repr(b) for b in agent_roots.BACKENDS),
                      status=400)
    if not agent_registry.is_enabled(backend):
        return JSONResponse(agent_registry.disabled_error(backend), status_code=400)
    return None


@router.post("/api/tasks/create")
def api_task_create(body: dict = Body(...),
                    x_fused: str | None = Header(default=None),
                    x_fused_page: str | None = Header(default=None)):
    """Start a task from a page: `{prompt, target?, title?, model?, effort?,
    backend?, permission_mode?, due?, queue?}` -> `{entry_id, key}`.

    `backend` — "claude", "copilot", "codex" or "gemini" — is which agent runs the task (D2).
    Omitted, it is the Preferences default AT CREATE: `schedule.create` pins
    `registry.default_id()` on the entry, so the `pending:` row and the run
    both name the agent the user saw, not the default of the day it fires. A
    backend the Preferences page has switched off is a 400 with
    `registry.disabled_error`'s body, before anything is stored (D17).

    `queue: false` — THIS TASK NEVER STANDS IN THE PROJECT QUEUE (Akshil,
    2026-10-04: "add option for turn on and off queue in the Task API"). It is
    the flag-off behaviour for one task, the same promise `/api/tasks/queue/force`
    makes to a waiting message: the conversation is marked forced under every
    name it will answer to BEFORE anything is dispatched, so the admission
    answers `run: true`, its sends pass the gate, and `reconcile` keeps it out
    of every line — beside whatever owns the folder, never interrupting it.
    Omitted or `true`, the task takes its place in the line exactly as before;
    with the project queue off there is no line and the field changes nothing.
    The switch itself is `GET`/`POST /api/tasks/queue`.

    `target` defaults to the calling page's app entry html (`_page_scope`).
    Stored with `origin: "page"` and, with no `due`, sent at once
    (`schedule.run_now`, the Board's drag path). `key` is the listing's key for
    the entry until its run mints a session — `pending:<entry_id>` — after which
    the row rekeys onto the session and `/api/tasks/changes` carries the swap.
    Does NOT wait for the spawn: the page follows the row, not the process."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    return _create_task(body, x_fused_page)


def _create_task(body: dict, x_fused_page: str | None, origin: str = "page"):
    """`api_task_create`'s body, past the `X-Fused` guard: validate, store and
    dispatch. `origin` is stamped on the entry — "page" for the desktop's own
    door, "phone" for the iOS app's (`routers/phone_tasks.py`), which is why
    this is a seam and not a body field: a page must not be able to claim it
    is the phone."""
    prompt = body.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip():
        return _error("prompt: required", status=400)
    mode_in = body.get("permission_mode") or "default"
    mode = _PAGE_PERMISSION_MODES.get(mode_in) if isinstance(mode_in, str) else None
    if mode is None:
        return _error("permission_mode: expected one of "
                      + ", ".join(repr(m) for m in _PAGE_PERMISSION_MODES),
                      status=400)
    fields = {}
    for field in ("target", "title", "model", "effort", "bot", "backend"):
        fields[field], refusal = _opt_str(body, field)
        if refusal is not None:
            return refusal
    # A BOT'S TASK skips this door's agent check: bots run on Claude whatever
    # the Claude switch says (D17, owner Q7), and `schedule.create` is the one
    # place that says so — it pins Claude and refuses any other agent.
    if not fields["bot"]:
        refusal = _backend_refusal(fields["backend"])
        if refusal is not None:
            return refusal
    # `bot`: the id of the bot starting this task (bots/bot.py `build`), kept on
    # the entry and handed back on the row so the bot's panel can list what it
    # started. Checked for the shape of an id (`_BOT_ID_RE`) and then against
    # the bots that exist, so the tag is a fact about a bot and never a label
    # some page sent: the bots side lists every tagged row as that bot's build
    # (builds.ts `isBuild`), which is only true of a bot (CodeRabbit, PR #1646).
    if fields["bot"]:
        if not _BOT_ID_RE.fullmatch(fields["bot"]):
            return _error("bot: expected a bot id", status=400)
        from fused_render.bots import store as bot_store  # noqa: PLC0415
        if fields["bot"] not in bot_store.list_ids():
            return _error(f"bot: no bot {fields['bot']!r}", status=400)
    target = fields["target"] or _page_scope(x_fused_page)[2]
    if not target:
        return _error("target: required — no target given and no X-Fused-Page "
                      "to default it from", status=400)
    resolved, refusal = schedule_api.resolve_target(target, "target")
    if refusal is not None:
        return refusal
    refusal = schedule_api.expert_home_refusal(resolved)
    if refusal is not None:
        return refusal
    # Fused Web (the sandbox/showcase app) keeps its own local canvas clones
    # at `~/Fused/canvas/<name>` and starts tasks against them right here,
    # through `fused.tasks.create` — never through `canvases.py`'s own
    # /clone or sync-start routes, which are the ONLY other callers of this
    # fetch. A Fused Web-only user (never opened a canvas in fused-render)
    # therefore reached the `workbench` plugin gate (agent._in_workbench_root)
    # with no clone on disk at all: the path check passed but
    # `_workbench_plugin_dir()` returned None, and the session got no skills,
    # silently. Kicking the same best-effort, off-thread, never-raising fetch
    # here closes that — including for a `~/Fused/canvas` folder created
    # after this server started, which startup's own kick cannot see.
    # Non-blocking (a thread start, maybe a no-op if one is already in
    # flight) and swallowed defensively anyway: a plumbing bug in the kick
    # must never fail the user's task.
    try:
        if skill_plugin.in_fused_web_canvas_root(resolved):
            from fused_render import canvases
            canvases._kick_workbench_skills()
    except Exception:  # noqa: BLE001 — never worth failing a task create
        logger.debug("could not kick the workbench skills fetch for %s",
                     resolved, exc_info=True)
    when, immediate, refusal = _page_due(body.get("due"))
    if refusal is not None:
        return refusal
    queue = body.get("queue", True)
    if not isinstance(queue, bool):
        return _error("queue: expected true or false", status=400)
    # WITH THE PROJECT QUEUE OFF THERE IS NO LINE TO LEAVE: `queue: false` is
    # then the ordinary road, and must not touch the manager at all — a
    # `queue_manager.get()` here would build the process-wide manager early,
    # so a later flip-on no longer reads as a first build (Bugbot, PR #1429).
    if not project_queue.enabled():
        queue = True
    try:
        entry = schedule.create(
            resolved, prompt, when, immediate=immediate,
            title=fields["title"] or None, model=fields["model"],
            effort=fields["effort"], permission_mode=mode, origin=origin,
            bot=fields["bot"], backend=fields["backend"])
    except schedule.BackendRefused as exc:
        return JSONResponse(exc.body, status_code=400)
    except ValueError as exc:
        return _error(str(exc), status=400)
    entry_id = str(entry.get("id") or "")
    key = tasks_store.pending_key(entry_id)
    if not queue:
        # Marked under the key the row answers to NOW; `learn_forced` carries
        # the mark onto the session id the run mints (queue_manager).
        queue_manager.get().mark_forced(key, entry_id)
    if immediate and not queue:
        # OUT OF EVERY LINE FIRST (`forget_entry`), as the force door does:
        # a dispatch outside the manager would otherwise leave this entry
        # standing in its folder's line as a phantom, and the message queued
        # behind it never got its turn once the folder freed (live QA,
        # 2026-10-06: a plain queued task sat `upcoming` for minutes after the
        # holder finished). Touches no owner.
        queue_manager.get().forget_entry(entry_id)
        # THE FORCE DOOR'S OWN ROAD (`api_queue_force`), not `run_now`: with
        # the project queue on, `run_now` on a busy folder is the Skip verb —
        # it files the entry at the head of that folder's line, which is the
        # one thing this opt-out exists to avoid (Bugbot, PR #1429).
        # `dispatch_entry` claims and sends without asking the folder; a
        # conversation that cannot take the message yet (`SpawnBusy`) leaves
        # the entry pending AND forced, and the tick's flag-off road sends
        # it, exactly as the force door promises.
        try:
            started = schedule.dispatch_entry(entry_id)
        except schedule.SpawnBusy:
            logger.debug("page task %s: forced dispatch deferred; the tick "
                         "sends it", entry_id, exc_info=True)
        except Exception:  # noqa: BLE001 — the loop still has the entry
            logger.debug("page task %s: forced dispatch failed; the tick "
                         "sends it", entry_id, exc_info=True)
        else:
            session_id = str((started or {}).get("session_id") or "")
            run_id = str((started or {}).get("run_id") or "")
            # THE NAMES THE RUN JUST MINTED ARE FORCED TOO, right now — the
            # force door writes them the same way (Bugbot, PR #1429): a gate,
            # a card answer or a send that holds only the new session id would
            # otherwise read the task as unforced until `learn_forced` caught
            # up, and put it back in a line.
            if session_id or run_id:
                queue_manager.get().mark_forced(session_id, run_id)
            if session_id:
                # The turn just began on this session; the manager's own
                # dispatch marks it the same way so the row reads running.
                try:
                    tasks_watch.mark_running(session_id)
                except Exception:  # noqa: BLE001 — a missed mark is the old behaviour
                    logger.debug("could not mark %s running", session_id,
                                 exc_info=True)
    elif immediate:
        try:
            schedule.run_now(entry_id)
        except Exception:  # noqa: BLE001 — the loop still has the entry
            logger.debug("page task %s: run_now failed; the tick sends it",
                         entry_id, exc_info=True)
    tasks_watch.notify({key})
    # `target` is the path the entry was STORED with (`resolve_target` took
    # `~` and a relative path and made them absolute), and `under` the folder
    # the listing's `?under=` accepts for it — so a handle watching a targeted
    # task scopes its feed to what the server stored, never to the raw string
    # the page typed (a relative one would 400 the scoped listing).
    under = resolved if os.path.isdir(resolved) else os.path.dirname(resolved)
    return {"entry_id": entry_id, "key": key, "target": resolved, "under": under}


@router.post("/api/tasks/{key}/send")
def api_task_send(key: str, body: dict = Body(...),
                  x_fused: str | None = Header(default=None)):
    """A follow-up into a task's conversation: `{text, model?, effort?,
    backend?}` -> `{queued, key}`.

    `backend`, when sent, must name the agent this conversation already runs
    on (D2: immutable) — anything else is a 400; the scheduled resume always
    carries the TASK's backend, so the right host is spawned whether or not
    the caller said. A task whose agent is switched off cannot take a follow-up
    either (D17): the row stays, read-only.

    A LIVE HOST TAKES IT, with nothing of the request's own settings — the
    chat composer's inbox path (`agent._send`), with the four empty strings
    `schedule._host_send` passes for the reasons its docstring gives (no
    respawn, no mid-session model switch). `model`/`effort` only apply when no
    host is up. With no host the message is stored (`origin: "page"`, resuming
    this session) and sent now through `schedule.run_now` — the scheduler's
    ordinary send, which owns the project queue: a busy folder, or a turn still
    open in this conversation, leaves it pending and `queued: true`.

    `pending:<entry>` is 409: there is no conversation to follow up yet."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    text = body.get("text")
    if not isinstance(text, str) or not text.strip():
        return _error("text: required", status=400)
    model, refusal = _opt_str(body, "model")
    if refusal is not None:
        return refusal
    effort, refusal = _opt_str(body, "effort")
    if refusal is not None:
        return refusal
    backend, refusal = _opt_str(body, "backend")
    if refusal is not None:
        return refusal
    refusal = _backend_refusal(backend)
    if refusal is not None:
        return refusal
    if tasks_store.pending_entry(key):
        return _error("not started yet — this task has no conversation to "
                      "send into until its first message runs", status=409)
    task = _collect().get(key)
    if task is None:
        return _error(f"no task with key {key!r}", status=404)
    session = str(task.get("session_id") or key)
    # `_collect` hands back the bare task: its project and target are `_place`'s
    # answers, and without them every follow-up read "no target to resume in".
    _place(task)
    target = str(task.get("target") or task.get("project") or "")
    if not target:
        return _error("this task has no target to resume in", status=409)
    owner = _row_backend(task, tasks_store.settings_state())
    if backend and backend != owner:
        return _error(f"this task runs on {owner}; its agent cannot change",
                      status=400)
    refusal = _backend_refusal(owner)
    if refusal is not None:
        return refusal

    delivered = claude_remote.admit([session], _deliver_page_send, key, task, target,
                                    session, text, model, effort, owner)
    if delivered == {"error": claude_remote.HELD}:
        return _error(claude_remote.HELD, status=409)
    # THE FILING GOES ONLY ONCE THE MESSAGE WAS TAKEN: a held or failed send
    # leaves an archived task archived.
    if isinstance(delivered, dict) and not delivered.get("error"):
        _unarchive_for_reply(key, str(task.get("session_id") or ""))
    return delivered


def _deliver_page_send(key, task, target, session, text, model, effort, owner):
    agent = project_queue.agent_module()
    if agent is not None:
        try:
            run_id = str((agent._live_host(target, session) or {}).get("run_id") or "")
            if run_id:
                res = agent._send(run_id, text, "", "", "", "")
                if isinstance(res, dict) and res.get("sent"):
                    tasks_watch.notify({key})
                    return {"queued": False, "key": key}
        except Exception:  # noqa: BLE001 — a host we cannot reach is a send
            logger.debug("page send %s: live host unreachable", key,
                         exc_info=True)

    # THE MODE THIS CONVERSATION WAS STARTED IN, where a stored entry started
    # it (`_minting_entry`): a page task created under "prompt" must not come
    # back under schedule's "auto" on its first follow-up. With no stored
    # entry (a chat-born session whose host has reaped) the fallback is
    # "prompt", NOT schedule's "auto" default: a page must never lift a
    # conversation the user ran under the strict mode to auto by writing to it.
    minted = _minting_entry(task)
    mode = next((str(e.get("permission_mode") or "") for e in task["entries"]
                 if str(e.get("id") or "") == minted), "") if minted else ""
    mode = mode or "prompt"
    try:
        entry = schedule.create(target, text, schedule._now(),
                                session_id=session, immediate=True,
                                model=model, effort=effort,
                                permission_mode=mode, origin="page",
                                backend=owner)
    except schedule.BackendRefused as exc:
        return JSONResponse(exc.body, status_code=400)
    except ValueError as exc:
        return _error(str(exc), status=400)
    entry_id = str(entry.get("id") or "")
    try:
        schedule.run_now(entry_id)
    except Exception:  # noqa: BLE001 — the loop still has the entry
        logger.debug("page send %s: run_now failed", entry_id, exc_info=True)
    # Queued is a fact about the store after the attempt, not about run_now's
    # `ok`: "already claimed" (the loop got there first) is `ok: false` and sent.
    state = next((str(e.get("state") or "") for e in schedule.list_entries()
                  if str(e.get("id") or "") == entry_id), "")
    tasks_watch.notify({key})
    return {"queued": state == schedule.PENDING, "key": key}


@router.post("/api/tasks/{key}/cancel")
def api_task_cancel(key: str, x_fused: str | None = Header(default=None)):
    """Stop the turn running in this task — the Stop button's `agent._cancel`
    (interrupt first, then the process tree) -> `{cancelled: true}`.

    A `pending:<entry>` key cancels that scheduled message instead (it has no
    run to stop). Nothing live -> 404 `{"error": "not_running"}`."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    entry_id = tasks_store.pending_entry(key)
    if entry_id:
        if schedule.cancel(entry_id) is not None:
            tasks_watch.notify({key})
            return {"cancelled": True}
        # NOT CANCELLABLE AS A MESSAGE ANY MORE — it has been claimed and may
        # already be running. `create` hands the page this pending key at once
        # and the handle holds it until the session row appears, so an early
        # cancel lands here while the run it started is going. Stop that run.
        target, session = _started_entry_session(entry_id)
        if not session:
            return _error("not_running", status=404)
        return _cancel_live(key, target, session)
    task = _collect().get(key)
    if task is None:
        return _error("not_running", status=404)
    session = str(task.get("session_id") or key)
    target = str(task.get("target") or task.get("project") or "")
    return _cancel_live(key, target, session)


# How long a cancel on a just-claimed entry waits for the scheduler to write the
# session its run minted. The spawn ordinarily reports inside a second or two;
# past this the cancel gives up with not_running rather than hang the page.
_CANCEL_SESSION_WAIT_S = 2.0
_CANCEL_SESSION_STEP_S = 0.1


def _started_entry_session(entry_id: str) -> tuple[str, str]:
    """`(target, session)` of a claimed entry's run, or `(target|"", "")`.

    `claude_session_id` is the session the scheduler recorded for the run. A
    `sending` entry with none yet is mid-spawn: poll briefly for it. Any other
    state with no session (pending again, failed, cancelled) has no run."""
    deadline = time.monotonic() + _CANCEL_SESSION_WAIT_S
    while True:
        entry = next((e for e in schedule.list_entries()
                      if str(e.get("id") or "") == entry_id), None)
        if entry is None:
            return "", ""
        target = str(entry.get("target") or "")
        session = str(entry.get("claude_session_id") or "")
        if session:
            return target, session
        if (str(entry.get("state") or "") != schedule.SENDING
                or time.monotonic() >= deadline):
            return target, ""
        time.sleep(_CANCEL_SESSION_STEP_S)


def _cancel_live(key: str, target: str, session: str):
    """Stop the turn open in `session` on `target` — `agent._cancel`, interrupt
    first — or 404 not_running when none is."""
    agent = project_queue.agent_module()
    if agent is None:
        return _error("the claude agent is not available", status=503)
    run_id = (str((agent._live_run(target, session) or {}).get("run_id") or "")
              if target else "")
    if not run_id:
        return _error("not_running", status=404)
    agent._cancel(run_id)
    tasks_watch.notify({key, session})
    return {"cancelled": True}
