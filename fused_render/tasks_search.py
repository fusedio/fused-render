"""Full-text search over every task's CONVERSATION, kept across restarts.

WHY THIS EXISTS (2026-12-09, task-search, D1608). The Tasks page's search box filters
the listing it already holds: title, id, folder, target and the three newest
message bodies. A word said forty turns ago, or anything Claude answered, was
never findable. The listing cannot carry whole threads (it is ~1.7 MB already),
so the server answers "which tasks said this" from an index of its own.

WHAT IS INDEXED. The words of the conversation and nothing else: what the user
typed (the same strip the listing uses, `tasks_store.strip_machinery`, then the
annotation notes) and Claude's text blocks. Tool calls, tool results, thinking,
images and API-error rows are skipped. That is what a person remembers saying
or reading, and it is a tiny fraction of the store: on the owner's machine
(2026-12-09) 1,816 transcripts and 5.4 GB on disk hold ~14 MB of conversation.

HOW IT STAYS CHEAP. A transcript is mostly tool results and progress rows, so
a line is screened by bytes before `json.loads`, exactly like
`routers/tasks._absorb` does: a tool_result record is dropped unparsed, and a
line is parsed only when it can be a user row or an assistant row with a text
block. Each file is read incrementally: its row remembers the byte offset just
past the last complete line, the size and the mtime, plus the 64 bytes before
that offset. A file still at least that long and still holding those bytes
there is read from the offset only; anything else (shrunk below the offset, or
rewritten so those bytes differ) is re-indexed whole, which costs one file. Only those bytes are checked: a rewrite
that keeps them and does not shrink the file reads as an append, and its
earlier rows stay. Claude Code only appends to a transcript, so that is the
trade for never re-reading a whole file to compare it.

THE FILE IS A CACHE, like `tasks_index`: per-stamp name in the global state
dir (`tasks-search-<stamp>.sqlite`), the stamp hashing the package version, this
module's source and `tasks_store`'s (the strip lives there), so a change to
what is extracted is a fresh file, never stale rows. Delete it and the next
search rebuilds it in the background.

EACH BUILD TOUCHES ONLY ITS OWN FILE. An erase (`forget`) scrubs this stamp's
index and leaves a forget marker that every other build applies to its own at
its next pass or startup; until then that build's answers leave the session
out (`_unapplied`). Another stamp's file is deleted only when it is not
open and nothing wrote it for 14 days (`_prune`). Markers are kept 30 days, so
this stamp's own index, if nothing wrote it for that long, is deleted and
rebuilt before it is used: erases from while it sat unused may have expired.

LAZY. Nothing happens at startup but applying erases (`redo_pending`, on its
own thread, only when there is one). The first search starts a background build
and is answered from whatever the file already holds, with `building: true`
until this process's first full pass completes. Later searches start a cheap
incremental pass when the last one is more than `FRESH_AFTER_SEC` old.

SQLite FTS5 with the `trigram` tokenizer: any substring of three or more
characters matches, case- and diacritic-insensitively, which is the same
contract as the client's own filter (`search-query.ts`: folded substring).
The tokenizer folds accents itself (`remove_diacritics`) on a sqlite that has
the option (3.45+); on an older one the indexed column holds the text already
FOLDED (`fold`) and `raw` keeps the words as said, for snippets (review, PR
#2797: "cafe" must find "Café" on every runtime).

QUERIES ARE TOKENS (2026-12-09, round 2). `parse_query` splits the words on
whitespace, keeps a `"quoted run"` as one exact phrase, and drops tokens under
three characters (no trigram to look them up; the client matches those on the
row alone). A word and the same word quoted are two tokens, as the page parses
them (`parseSearch`), so a hit's token indexes are the page's own positions. A task's conversation answers each token on its own — anywhere in
the thread, not all in one message — because the page ANDs tokens across
everything a task has: "deploy rollback" finds the task titled "deploy" whose
conversation says "rollback". So every hit says WHICH tokens its transcript
holds (`tokens`, indexes into the parsed list), how many messages hold all of
those (`count`), and a snippet from the newest such message.
"""
from __future__ import annotations

import hashlib
import inspect
import json
import logging
import os
import re
import sqlite3
import sys
import threading
import time
import unicodedata
from pathlib import Path

from fused_render import __version__, tasks_store

logger = logging.getLogger(__name__)

_PREFIX = "tasks-search-"
_SUFFIX = ".sqlite"
#: Another stamp's index file is deleted only when nothing has written it for
#: this long (`_prune`): it may be the live index of another build sharing the
#: state dir (the installed app beside a dev server), and is never deleted for
#: being one of many.
_MAX_AGE_S = 14 * 86400

#: A query shorter than this has no trigram to look up: FTS5's trigram
#: tokenizer matches nothing below three characters.
MIN_QUERY = 3
#: A query longer than this is cut: nobody types it, and every token is a scan.
MAX_QUERY = 200
#: At most this many tokens are looked up (the rest are the client's alone).
MAX_TOKENS = 8
#: How old the last pass may be before a search starts another (in the
#: background; the search itself never waits for it).
FRESH_AFTER_SEC = 5.0
#: Snippet width, in characters, and how much of it goes before the match.
SNIPPET_CHARS = 120
_SNIPPET_LEAD = 20  # the client's line ellipsises its end: keep the match early
#: The bytes kept from just before a file's offset, to tell an append from a
#: rewrite that happens to be at least as long.
_GUARD = 64
#: Read size for one transcript; a file is never read whole into memory.
_CHUNK = 8 * 1024 * 1024
#: A line still unfinished past this many bytes is dropped unread, like a
#: tool result: nobody typed or was answered that much prose in one message.
_MAX_LINE = 4 * _CHUNK
#: Rows written before a commit during a pass: big enough that a cold build
#: is not one fsync per file, small enough that a search sees progress.
_COMMIT_EVERY = 40

# The screens, as bytes. Claude Code writes compact JSON; the spaced spelling
# is what a `json.dumps` fixture writes. A quote inside a JSON string is
# escaped, so typed prose that MENTIONS `"type":"tool_result"` never matches.
_TOOL_RESULT = (b'"type":"tool_result"', b'"type": "tool_result"')
_SIDECHAIN = (b'"isSidechain":true', b'"isSidechain": true')
_USER = (b'"type":"user"', b'"type": "user"')
_ASSISTANT = (b'"type":"assistant"', b'"type": "assistant"')
_TEXT = (b'"type":"text"', b'"type": "text"')
_QUEUED = (b'"type":"queued_command"', b'"type": "queued_command"')

_WS = re.compile(r"\s+")
# C0 controls but tab and newlines: never prose, and \x02/\x03 are the
# highlight markers `snippet` splits on, so indexed text must not carry them.
_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f]")
_HL_OPEN, _HL_CLOSE = "\x02", "\x03"

_LOCK = threading.Lock()  # one pass at a time in this process
_STATE = threading.Lock()  # guards the fields below
_thread: threading.Thread | None = None
_built = False  # this process finished one full pass
_failed = False  # the last pass raised (cleared when the next one starts)
_last_pass = 0.0  # monotonic end of the last pass
_progress = (0, 0)  # (files done, files seen) of the running or last pass
_stamp: str | None = None
_pruned = False
_own_checked = False  # `_drop_stale_own` ran in this process
#: Set by `forget` while it waits for the running pass: the pass commits what
#: it has and stops between two files, so the erase is not held for a whole
#: cold build (the next search or re-ask starts the pass again).
_YIELD = threading.Event()
_forgetting = 0  # forgets waiting or running (`_STATE`); `_YIELD` is set while > 0
#: The last pass stopped for an erase before its end (`_STATE`): it is run
#: again the moment the last erase is done (`_resume_locked`), whatever the
#: freshness gate says — a re-ask never starts one, and the transcripts it
#: had not reached would stay stale until a later search (Bugbot, #2924).
_unfinished = False
#: What `forget` could not finish on this stamp's index (a checkpoint blocked
#: by a reader, a file Windows would not delete while it was open), one MARKER
#: FILE PER ENTRY: `<index>.pending-<what>-<unique>`, `what` "checkpoint" or
#: "unlink". Redone after a pass and at startup (`redo_pending`), by a process
#: of that stamp only; on disk, so a restart in between still finishes it. One
#: file each, so processes sharing the stamp never lose each other's entries,
#: and a marker is removed only by the process that saw it and did its work.
_PENDING_TAG = ".pending-"
#: AN ERASE, FOR EVERY OTHER BUILD'S INDEX: `tasks-search-forget-<unique>.json`
#: holding the session id and transcript path (`forget`). Each process applies
#: it to ITS OWN index at its next pass and at startup and records it there
#: (`forgot`); none ever opens another stamp's file. Kept `_FORGET_KEEP_S`,
#: longer than `_MAX_AGE_S`: an index idle that long is deleted anyway.
_FORGET_PREFIX = "tasks-search-forget-"
_FORGET_KEEP_S = 30 * 86400
#: How long a scrub's checkpoint waits on readers before it is left pending:
#: the connection's own 30 s busy timeout held the erase that long.
_CHECKPOINT_WAIT_MS = 1000


def _has(line: bytes, needles: tuple[bytes, ...]) -> bool:
    return any(n in line for n in needles)


def _fingerprint() -> str:
    global _stamp
    if _stamp is not None:
        return _stamp
    # The sqlite library too: FTS5's secure-delete (`_connect`) writes its
    # index in a format an older sqlite cannot read, so a downgrade is a
    # fresh file, never an unreadable one.
    parts = [__version__, sqlite3.sqlite_version]
    for mod in (tasks_store, sys.modules[__name__]):
        try:
            parts.append(inspect.getsource(mod))
        except (OSError, TypeError):
            parts.append(getattr(mod, "__name__", repr(mod)))
    _stamp = hashlib.blake2b("\n".join(parts).encode("utf-8"), digest_size=8).hexdigest()
    return _stamp


def path() -> str:
    return os.path.join(tasks_store.STATE_DIR, f"{_PREFIX}{_fingerprint()[:16]}{_SUFFIX}")


def _stale_others() -> list[str]:
    """Other stamps' index files nothing has written for `_MAX_AGE_S` (the
    file, its WAL or its SHM): what `_prune` drops. Age only, never rank: a
    live index of another build is written by its passes and so never stale."""
    state = tasks_store.STATE_DIR
    current = os.path.basename(path())
    cutoff = time.time() - _MAX_AGE_S
    out = []
    for name in os.listdir(state):
        if not (name.startswith(_PREFIX) and name.endswith(_SUFFIX)) or name == current:
            continue
        # Open somewhere (sqlite keeps the SHM while a connection does, and
        # drops it on a clean close): maybe a live build whose passes found
        # nothing to write for weeks — never deleted.
        if os.path.exists(os.path.join(state, name + "-shm")):
            continue
        newest = _last_write(os.path.join(state, name))
        if newest and newest < cutoff:
            out.append(name)
    return out


def _last_write(full: str) -> float:
    """The newest mtime of an index file, its WAL and its SHM (0: none)."""
    newest = 0.0
    for suffix in ("", "-wal", "-shm"):
        try:
            newest = max(newest, os.stat(full + suffix).st_mtime)
        except OSError:
            continue
    return newest


def _own_stale() -> bool:
    """Has nothing written this stamp's index for `_FORGET_KEEP_S`? Then the
    forget markers of the erases since may have expired unapplied, and it
    must not be read: deleted and rebuilt (`_drop_stale_own`)."""
    newest = _last_write(path())
    return bool(newest) and newest < time.time() - _FORGET_KEEP_S


def _drop_stale_own() -> None:
    """Once per process, before this stamp's index is first used. A stale
    index that cannot be deleted RAISES and stays unchecked (review, #2924):
    it is never opened while it is there, and the next use tries again — a
    failed pass is retried by a later search, the reader refuses it too
    (`_reader`)."""
    global _own_checked
    if _own_checked:
        return
    if _own_stale():
        logger.info("tasks search: index unused for %d days, rebuilding", _FORGET_KEEP_S // 86400)
        if not _unlink(os.path.basename(path())):
            raise OSError("tasks search: a stale index could not be deleted")
    _own_checked = True


def _prune() -> None:
    """Once per process: drop other stamps' files nothing has written for 14
    days (`_stale_others`). Never raises."""
    global _pruned
    if _pruned:
        return
    _pruned = True
    try:
        state = tasks_store.STATE_DIR
        for name in _stale_others():
            if _unlink(name):
                # …and what was pending for it: only its own build redoes
                # those, and that build is gone.
                for n in os.listdir(state):
                    if n.startswith(name + _PENDING_TAG):
                        try:
                            os.unlink(os.path.join(state, n))
                        except OSError:
                            pass
    except Exception:  # noqa: BLE001 - housekeeping must never matter
        logger.debug("tasks search: prune failed", exc_info=True)


def _connect() -> sqlite3.Connection:
    os.makedirs(tasks_store.STATE_DIR, exist_ok=True)
    _drop_stale_own()
    con = sqlite3.connect(path(), timeout=30.0, isolation_level=None,
                          check_same_thread=False)
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA synchronous=NORMAL")
    # A freed page is zeroed, not left holding the text it had: a rewritten
    # transcript's old rows and an FTS merge's old segments (`forget`).
    con.execute("PRAGMA secure_delete=ON")
    con.execute("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)")
    con.execute(
        "CREATE TABLE IF NOT EXISTS files ("
        " id INTEGER PRIMARY KEY, path TEXT UNIQUE NOT NULL,"
        " size INTEGER NOT NULL, mtime_ns INTEGER NOT NULL,"
        " offset INTEGER NOT NULL, guard BLOB NOT NULL, turn TEXT NOT NULL DEFAULT '')")
    # One row per message. `file_id` rides UNINDEXED in the FTS row so a query
    # groups by file without a join; `msgs` is its indexed twin, for deleting
    # one file's rows without scanning the whole table.
    con.execute(
        "CREATE VIRTUAL TABLE IF NOT EXISTS docs USING fts5("
        f" body, raw UNINDEXED, file_id UNINDEXED, role UNINDEXED, at UNINDEXED,"
        f" anchor UNINDEXED, tokenize='{_tokenizer(con)}')")
    con.execute(
        "CREATE TABLE IF NOT EXISTS msgs (id INTEGER PRIMARY KEY, file_id INTEGER NOT NULL)")
    con.execute("CREATE INDEX IF NOT EXISTS msgs_file ON msgs(file_id)")
    stamp = _fingerprint()
    row = con.execute("SELECT value FROM meta WHERE key='version'").fetchone()
    if row is None or row[0] != stamp:
        # Per-stamp files make this a fresh file, a 16-hex collision or a
        # corrupt one: start it empty. Asked again INSIDE the write lock: a
        # second process sharing the file may have stamped it (and started
        # filling it) between the read above and this transaction.
        con.execute("BEGIN IMMEDIATE")
        row = con.execute("SELECT value FROM meta WHERE key='version'").fetchone()
        if row is None or row[0] != stamp:
            con.execute("DELETE FROM files")
            con.execute("DELETE FROM docs")
            con.execute("DELETE FROM msgs")
            con.execute("INSERT OR REPLACE INTO meta VALUES ('version', ?)", (stamp,))
        con.execute("COMMIT")
    _secure_delete(con)
    _prune()
    return con


def _secure_delete(con: sqlite3.Connection) -> bool:
    """Switch FTS5's `secure-delete` on for this file's `docs` (kept in the
    table's config; sqlite 3.44+), so every delete — a rewritten transcript
    re-indexed by a pass as much as an erase (`forget`) — takes the words out
    of the index's segments instead of leaving delete markers beside them.
    Set from the file's first connection, not the first erase (review, PR
    #2797). False on a sqlite without the option."""
    try:
        row = con.execute("SELECT v FROM docs_config WHERE k='secure-delete'").fetchone()
        if row is not None and row[0] == 1:
            return True
        con.execute("INSERT INTO docs(docs, rank) VALUES('secure-delete', 1)")
        return True
    except sqlite3.Error:
        return False


def _tokenizer(con: sqlite3.Connection) -> str:
    """`trigram` folding case and diacritics; without `remove_diacritics` on a
    sqlite older than 3.45, which does not know the option (case only) — the
    pass then indexes folded text itself (`_folds`)."""
    full = "trigram case_sensitive 0 remove_diacritics 1"
    try:
        con.execute(f"CREATE VIRTUAL TABLE temp.probe USING fts5(x, tokenize='{full}')")
        con.execute("DROP TABLE temp.probe")
        return full
    except sqlite3.OperationalError:
        return "trigram case_sensitive 0"


def _folds(con: sqlite3.Connection) -> bool:
    """Does this file index FOLDED text (`body` = `fold(raw)`)? True on a
    sqlite whose tokenizer cannot strip accents itself (`_tokenizer`)."""
    made = con.execute("SELECT sql FROM sqlite_master WHERE name='docs'").fetchone()
    return "remove_diacritics" not in (made[0] if made else "")


def _reader() -> sqlite3.Connection | None:
    """A READ-ONLY connection for a query, or None when the file is not ready
    (absent, schema not created yet, or stamped by another derivation). Never
    writes: no pragma, no CREATE, no prune, no write lock — a search must not
    contend with the pass filling the file, nor create it."""
    p = path()
    if not os.path.exists(p) or (not _own_checked and _own_stale()):
        return None  # absent, or stale until a pass drops it (`_drop_stale_own`)
    # `as_uri` spells the path the way SQLite's URI parser reads it on every
    # platform (`file:///C:/…` on Windows; a quoted drive colon is not).
    con = sqlite3.connect(f"{Path(os.path.abspath(p)).as_uri()}?mode=ro", uri=True,
                          timeout=5.0, check_same_thread=False)
    try:
        row = con.execute("SELECT value FROM meta WHERE key='version'").fetchone()
        con.execute("SELECT 1 FROM docs LIMIT 0")
    except sqlite3.Error:
        con.close()
        return None
    if row is None or row[0] != _fingerprint():
        con.close()
        return None
    return con


# ------------------------------------------------------------------ extraction


def _user_text(obj: dict) -> str:
    """The words a person typed in one user record, or "". Same refusals as
    `routers/tasks._prompt` (meta, sidechain, compact summary, machinery, the
    stop marker), and the same strip; the client's marker for a wordless send
    ("pane screenshot") is not a word anybody typed, so it is not indexed."""
    if obj.get("type") != "user" or obj.get("isMeta") or obj.get("isSidechain") \
            or obj.get("isCompactSummary"):
        return ""
    message = obj.get("message")
    if not isinstance(message, dict) or message.get("role") != "user":
        return ""
    text = tasks_store.first_text(message.get("content")).strip()
    if not text or tasks_store.is_machinery(text) or tasks_store.is_interrupt_mark(text):
        return ""
    return tasks_store.strip_machinery(text) or tasks_store.ann_notes(text)


def _assistant_text(obj: dict) -> str:
    """Claude's text blocks in one assistant record, joined; "" for a record
    that is only tool calls or thinking, and for an API-error row (a failed
    call's report is not something Claude said)."""
    if obj.get("type") != "assistant" or obj.get("isSidechain") or obj.get("isApiErrorMessage"):
        return ""
    message = obj.get("message")
    if not isinstance(message, dict):
        return ""
    content = message.get("content")
    if isinstance(content, str):
        return content.strip()
    if not isinstance(content, list):
        return ""
    parts = [b.get("text", "") for b in content
             if isinstance(b, dict) and b.get("type") == "text"
             and isinstance(b.get("text"), str)]
    return "\n".join(p for p in parts if p.strip()).strip()


def line_message(line: bytes) -> tuple[str, float, str, str] | None:
    """One raw JSONL line as `(role, at, uuid, text)` — role "user" or
    "assistant", `at` epoch seconds (0 when unstamped), the uuid the chat draws
    it under (the record's own; a mid-run line's `source_uuid`: `_steered`) —
    or None for a line that is no conversation. Screened before parsing: see
    the module docstring."""
    if _has(line, _TOOL_RESULT) or _has(line, _SIDECHAIN):
        return None
    steered = _steered(line)
    if steered is not None:
        return ("user", *steered)
    if _has(line, _USER):
        kind = "user"
    elif _has(line, _ASSISTANT) and _has(line, _TEXT):
        kind = "assistant"
    else:
        return None
    try:
        obj = json.loads(line)
    except ValueError:
        return None
    if not isinstance(obj, dict):
        return None
    text = _user_text(obj) if kind == "user" else _assistant_text(obj)
    text = _CONTROL.sub("", text).strip()
    if not text:
        return None
    uuid = obj.get("uuid")
    return (kind, tasks_store.epoch(obj.get("timestamp")) or 0.0,
            uuid if isinstance(uuid, str) else "", text)


def _steered(line: bytes) -> tuple[float, str, str] | None:
    """A line the person typed INTO A RUNNING TURN as `(at, uuid, text)`, or
    None for any other line. Claude Code persists such a line as an
    `attachment` of type `queued_command`, never as a `user` record, and the
    chat draws it as its own user bubble (`agent._steered_prompt`: human
    origin only — no task-notification, meta, peer or coordinator line —
    keyed by `source_uuid`). So it is indexed as a user message that lands on
    itself, and Claude's text after it answers THAT bubble: anchored to the
    typed message before it, the chat looked for the words in an exchange
    that ends at this bubble and never found them (D1608)."""
    if not _has(line, _QUEUED) or _has(line, _SIDECHAIN):
        return None
    try:
        obj = json.loads(line)
    except ValueError:
        return None
    att = obj.get("attachment") if isinstance(obj, dict) else None
    if obj.get("type") != "attachment" or not isinstance(att, dict) \
            or att.get("type") != "queued_command" or att.get("isMeta") \
            or att.get("commandMode") == "task-notification":
        return None
    origin = att.get("origin")
    if isinstance(origin, dict) and origin.get("kind") not in (None, "human"):
        return None
    text = tasks_store.first_text(att.get("prompt")).strip()
    if not text or tasks_store.is_machinery(text) or tasks_store.is_interrupt_mark(text):
        return None
    text = _CONTROL.sub("", tasks_store.strip_machinery(text) or tasks_store.ann_notes(text)).strip()
    uuid = att.get("source_uuid") or obj.get("uuid")
    if not text or not isinstance(uuid, str) or not uuid:
        return None
    return tasks_store.epoch(obj.get("timestamp")) or 0.0, uuid, text


def line_text(line: bytes) -> str:
    """One raw JSONL line's conversation text, or "" (`line_message`'s text)."""
    msg = line_message(line)
    return msg[3] if msg else ""


# ------------------------------------------------------------------- indexing


def _file_texts(p: str, start: int, turn: str = "") -> tuple[list[tuple[str, float, str, str]], int, bytes, str] | None:
    """Read `p` from `start` to its last newline: the messages found as
    `(role, at, anchor, text)`, the new offset, the guard bytes before it, and
    the turn the read ended in. None when the file is unreadable.

    `anchor` is what the chat can land on (`msg=`): a typed message's own uuid,
    and for Claude's text the uuid of the turn it answers (the newest typed
    message before it, a line typed into a running turn included:
    `_steered`) — `turn` carries that across incremental reads."""
    texts: list[tuple[str, float, str, str]] = []
    offset = start
    try:
        with open(p, "rb") as fh:
            fh.seek(start)
            rest = b""
            skip = False  # inside a long line already known to hold no prose
            while True:
                at = fh.tell()
                block = fh.read(_CHUNK)
                if not block:
                    break
                if skip:
                    nl = block.find(b"\n")
                    if nl < 0:
                        continue
                    # `offset` moves only past a whole line: a dropped line
                    # still being written is read again by the next pass.
                    skip = False
                    offset = at + nl + 1
                    block = block[nl + 1:]
                data = rest + block
                cut = data.rfind(b"\n")
                if cut < 0:
                    # One line longer than a read. A tool result says so in
                    # its head (where the record's type is written), and
                    # `line_text` would drop it anyway: stop holding it, and
                    # anything past `_MAX_LINE`, instead of buffering it whole.
                    if _has(data, _TOOL_RESULT) or _has(data, _SIDECHAIN) \
                            or len(data) >= _MAX_LINE:
                        rest = b""
                        skip = True
                    else:
                        rest = data
                    continue
                for line in data[:cut].split(b"\n"):
                    if line:
                        msg = line_message(line)
                        if msg:
                            role, when, uuid, text = msg
                            if role == "user" and uuid:
                                turn = uuid
                            texts.append((role, when, uuid if role == "user" and uuid else turn, text))
                offset += cut + 1
                rest = data[cut + 1:]
            fh.seek(max(0, offset - _GUARD))
            guard = fh.read(offset - max(0, offset - _GUARD))
    except OSError:
        return None
    return texts, offset, guard, turn


def _read_guard(p: str, offset: int) -> bytes | None:
    lo = max(0, offset - _GUARD)
    try:
        with open(p, "rb") as fh:
            fh.seek(lo)
            return fh.read(offset - lo)
    except OSError:
        return None


def _drop_file(con: sqlite3.Connection, file_id: int) -> None:
    con.execute("DELETE FROM docs WHERE rowid IN (SELECT id FROM msgs WHERE file_id=?)",
                (file_id,))
    con.execute("DELETE FROM msgs WHERE file_id=?", (file_id,))


def _index_one(con: sqlite3.Connection, p: str, size: int, mtime_ns: int,
               folds: bool = False) -> bool:
    """Bring one file's rows up to date. Inside the caller's write transaction,
    and re-reads the file's row there, so two processes sharing the file can
    never both append the same bytes. True when it wrote anything. `folds`:
    index `fold(text)` and keep the text in `raw` (`_folds`)."""
    row = con.execute("SELECT id, size, mtime_ns, offset, guard, turn FROM files WHERE path=?",
                      (p,)).fetchone()
    start = 0
    file_id = None
    turn = ""
    if row is not None:
        file_id, old_size, old_mtime, offset, guard, old_turn = row
        if old_size == size and old_mtime == mtime_ns:
            return False
        if size >= offset and _read_guard(p, offset) == bytes(guard):
            start = offset  # an append (or a touch): read the new bytes only
            turn = old_turn or ""
        else:
            _drop_file(con, file_id)  # shrunk or rewritten: index it again
    read = _file_texts(p, start, turn)
    if read is None:
        return False
    texts, offset, guard, turn = read
    if file_id is None:
        file_id = con.execute(
            "INSERT INTO files (path, size, mtime_ns, offset, guard, turn) VALUES (?,?,?,?,?,?)",
            (p, size, mtime_ns, offset, guard, turn)).lastrowid
    else:
        con.execute("UPDATE files SET size=?, mtime_ns=?, offset=?, guard=?, turn=? WHERE id=?",
                    (size, mtime_ns, offset, guard, turn, file_id))
    for role, when, anchor, text in texts:
        rowid = con.execute("INSERT INTO msgs (file_id) VALUES (?)", (file_id,)).lastrowid
        con.execute(
            "INSERT INTO docs (rowid, body, raw, file_id, role, at, anchor) VALUES (?,?,?,?,?,?,?)",
            (rowid, fold(text) if folds else text, text if folds else "", file_id, role, when, anchor))
    return True


def sync() -> int:
    """One pass over every transcript on the machine; returns how many files
    it (re)indexed. Synchronous: the background thread runs it, and tests
    call it directly."""
    global _built, _failed, _last_pass, _progress, _unfinished
    with _LOCK:
        started = time.monotonic()
        paths = tasks_store.transcripts()
        with _STATE:
            _progress = (0, len(paths))
        # What an erase left pending first: an index it could not delete may
        # be one `_connect` cannot open either, and the retry after the pass
        # would then never run (review, #2924).
        _redo_pending()
        con = _connect()
        try:
            _apply_forgets(con)
        except sqlite3.Error:
            # An index that cannot take an erase is not read again: dropped,
            # and this pass rebuilds it.
            logger.warning("tasks search: could not apply an erase; rebuilding the index", exc_info=True)
            con.close()
            _unlink_or_mark(os.path.basename(path()))
            con = _connect()
        wrote = 0
        try:
            known = {p: fid for fid, p in con.execute("SELECT id, path FROM files")}
            folds = _folds(con)
            pending = 0
            con.execute("BEGIN IMMEDIATE")
            for i, p in enumerate(paths):
                if _YIELD.is_set():
                    break  # a `forget` is waiting: commit, stop, run again later
                try:
                    st = os.stat(p)
                except OSError:
                    continue
                if _index_one(con, p, st.st_size, st.st_mtime_ns, folds):
                    wrote += 1
                    pending += 1
                if pending >= _COMMIT_EVERY:
                    con.execute("COMMIT")
                    con.execute("BEGIN IMMEDIATE")
                    pending = 0
                with _STATE:
                    _progress = (i + 1, len(paths))
            stopped = _YIELD.is_set()
            if not stopped:
                # Files gone from disk take their rows with them.
                alive = set(paths)
                for p, fid in known.items():
                    if p not in alive:
                        _drop_file(con, fid)
                        con.execute("DELETE FROM files WHERE id=?", (fid,))
            con.execute("COMMIT")
        except BaseException:
            if con.in_transaction:
                con.execute("ROLLBACK")
            raise
        finally:
            con.close()
        _redo_pending()
        if stopped:
            # Not a whole pass: `building` stays as it was, and it runs again
            # from here once the erase is done (`_resume_locked`).
            with _STATE:
                _unfinished = True
            return wrote
        with _STATE:
            _unfinished = False
            _built = True
            _failed = False
            _last_pass = time.monotonic()
        if wrote:
            logger.info("tasks search: indexed %d of %d transcripts in %.2fs",
                        wrote, len(paths), time.monotonic() - started)
        return wrote


def _run() -> None:
    global _thread, _failed, _last_pass, _unfinished
    # This pass is the resumed one: a stop during it sets the flag again, and
    # a pass that raises leaves it clear, so the retry waits for a search
    # (`ensure_fresh`'s cooldown) instead of restarting at once (review, #2924).
    with _STATE:
        _unfinished = False
    try:
        sync()
    except Exception:  # noqa: BLE001 - a failed pass is retried by a later search
        logger.warning("tasks search: pass failed", exc_info=True)
        with _STATE:
            _failed = True
            _last_pass = time.monotonic()
    finally:
        with _STATE:
            _thread = None
            _resume_locked()


def _resume_locked() -> None:
    """With `_STATE` held: run the pass an erase stopped, now that no erase
    waits (`_unfinished`). Called as a pass thread ends and as an erase ends,
    so whichever comes last starts it."""
    global _thread
    if _unfinished and _forgetting == 0 and _thread is None:
        _thread = threading.Thread(target=_run, name="tasks-search", daemon=True)
        _thread.start()


def ensure_fresh(missing: bool = False) -> None:
    """Start a background pass unless one is running or the last one is
    younger than `FRESH_AFTER_SEC`. Never waits. `missing`: the index file is
    gone, so a pass is started inside that window too — unless the last one
    failed, whose cooldown still holds (review, #2924).

    A RETRY CLEARS THE LAST FAILURE as it starts (review, PR #2797): left set,
    the answers read during the retry said `error` beside `refreshing`, the
    page stopped asking, and what the retry found never reached it. A retry
    that fails again sets it again (`_run`)."""
    global _thread, _failed
    with _STATE:
        if _thread is not None:
            return
        if (_built or _failed) and time.monotonic() - _last_pass < FRESH_AFTER_SEC \
                and not (missing and not _failed):
            return
        _failed = False
        _thread = threading.Thread(target=_run, name="tasks-search", daemon=True)
        _thread.start()


def ensure_started() -> None:
    """A RE-ASK'S PASS (`refresh=0`). A re-ask only reads, so polling waits out
    the pass the first ask started instead of starting the next — but with no
    pass running, and the index file missing or this process's first pass
    never finished (a fresh process the page was already polling, a pass a
    `forget` stopped), nothing would ever end `building` and the page would
    poll forever. Then one is started (review, PR #2797)."""
    with _STATE:
        idle = _thread is None
        unbuilt = not (_built or _failed)
    if not idle:
        return
    if unbuilt:
        ensure_fresh()
    elif not os.path.exists(path()):
        ensure_fresh(missing=True)


def status() -> dict:
    """`building` until this process's first pass ends, either way; `error`
    when the last pass failed, so a caller polling on `building` stops.
    `refreshing` while any pass runs (a later, incremental one included): an
    answer read meanwhile may miss what that pass adds, so the caller asks
    once more after it. `indexed` / `total` are that pass's progress (files)."""
    with _STATE:
        done, seen = _progress
        return {"building": not (_built or _failed), "error": _failed,
                "refreshing": _thread is not None,
                "indexed": done, "total": seen}


def forget(session_id: str, transcript: str | None = None) -> None:
    """AN ERASED SESSION'S WORDS LEAVE THE INDEX before the erase answers
    (`routers/tasks.erase_task`; review, PR #2797). The index is a second copy
    of the conversation on disk, and a pass only drops a gone file's rows the
    next time somebody searches — so this stamp's index loses its rows for
    `<session_id>.jsonl` in every project dir, and `transcript` itself, now.
    Never raises.

    A PROCESS ONLY TOUCHES ITS OWN STAMP'S INDEX. Other builds sharing the
    state dir (the installed app beside a dev server) may have theirs open and
    mid-build, on a sqlite that cannot read this one's format: an erase here
    writes a forget marker (`_FORGET_PREFIX`) and each of them applies it to
    its own index at its next pass or startup (`_apply_forgets`).

    BETWEEN PASSES. It asks a running pass in this process to stop (`_YIELD`:
    the pass commits and ends between two files; held while any forget waits)
    and takes the pass lock. Another process of the same stamp writes under
    the file's write lock: one that read the transcript before it went commits
    first and this delete then takes its rows; one after can no longer read it.

    NO COPY LEFT IN THE FILE: FTS5 `secure-delete` (on from the file's first
    connection, `_secure_delete`) takes the words out of the segments,
    `secure_delete` zeroes freed pages and a TRUNCATE checkpoint drops the WAL
    frames that held them. A checkpoint a reader blocks is not waited on
    (`_CHECKPOINT_WAIT_MS`) but recorded and retried (`redo_pending`). An
    index that cannot be edited (locked past the timeout, corrupt) is deleted:
    a cache, rebuilt by the next search."""
    global _forgetting
    marker = _write_forget(session_id, transcript)
    full = path()
    with _STATE:
        _forgetting += 1
        _YIELD.set()
    with _LOCK:
        try:
            if os.path.exists(full):
                try:
                    _scrub(full, [(session_id, transcript)], [marker] if marker else [])
                except Exception:  # noqa: BLE001 - the words must still go: drop the cache
                    logger.warning("tasks search: could not forget %s; removing the index",
                                   session_id, exc_info=True)
                    _unlink_or_mark(os.path.basename(full))
            _redo_pending()
        finally:
            # Inside the lock: a pass that takes it next sees the flag only
            # while another forget is still waiting for it.
            with _STATE:
                _forgetting -= 1
                if _forgetting == 0:
                    _YIELD.clear()
    with _STATE:
        _resume_locked()


def _write_forget(session_id: str, transcript: str | None) -> str | None:
    """The forget marker for every other build's index; its name, or None."""
    name = f"{_FORGET_PREFIX}{time.time_ns()}-{os.getpid()}-{threading.get_ident()}.json"
    target = os.path.join(tasks_store.STATE_DIR, name)
    try:
        os.makedirs(tasks_store.STATE_DIR, exist_ok=True)
        fd = os.open(target, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump({"session": session_id, "path": transcript or ""}, fh)
        return name
    except OSError:
        logger.warning("tasks search: could not record an erase for other builds", exc_info=True)
        return None


def _forget_markers(drop_old: bool = True) -> list[tuple[str, str, str]]:
    """`(marker, session id, path)` for every forget marker young enough to
    keep; older ones are removed (any process may: no index that old is
    kept) unless `drop_old` is False (the query path only reads)."""
    state = tasks_store.STATE_DIR
    out = []
    try:
        names = [n for n in os.listdir(state) if n.startswith(_FORGET_PREFIX) and n.endswith(".json")]
    except OSError:
        return out
    cutoff = time.time() - _FORGET_KEEP_S
    for n in names:
        full = os.path.join(state, n)
        try:
            if os.stat(full).st_mtime < cutoff:
                if drop_old:
                    os.unlink(full)
                    _MARKER_CACHE.pop(n, None)
                continue
            # A marker is written once and never changed: parsed once per
            # process (the query path asks on every search).
            got = _MARKER_CACHE.get(n)
            if got is None:
                with open(full, encoding="utf-8") as fh:
                    data = json.load(fh)
                if not (isinstance(data, dict) and isinstance(data.get("session"), str) and data["session"]):
                    continue
                got = (data["session"], data.get("path") if isinstance(data.get("path"), str) else "")
                _MARKER_CACHE[n] = got
        except (OSError, ValueError):
            continue
        out.append((n, *got))
    return out


#: marker name -> (session id, path): `_forget_markers`' parsed reads.
_MARKER_CACHE: dict[str, tuple[str, str]] = {}


def _apply_forgets(con: sqlite3.Connection) -> None:
    """Every forget marker this index has not applied yet, applied (another
    build's erase, or one of ours a failed scrub left): its rows deleted,
    scrubbed, and the marker recorded in `forgot`. Called with the pass lock
    held, before a pass and at startup."""
    con.execute("CREATE TABLE IF NOT EXISTS forgot (marker TEXT PRIMARY KEY)")
    done = {r[0] for r in con.execute("SELECT marker FROM forgot")}
    markers = _forget_markers()
    gone = done - {m[0] for m in markers}
    if gone:  # expired markers: nothing left to tell apart
        con.executemany("DELETE FROM forgot WHERE marker=?", [(m,) for m in gone])
    todo = [m for m in markers if m[0] not in done]
    if not todo:
        return
    _scrub_with(con, [(sid, p) for _n, sid, p in todo], [n for n, _s, _p in todo])
    if not _checkpoint(con):
        _mark_pending(os.path.basename(path()), "checkpoint")


def _unapplied(con: sqlite3.Connection) -> tuple[set[str], set[str]]:
    """The transcript paths and `<session>.jsonl` names of every forget marker
    this index has not applied yet: AN ERASE IS HONOURED BEFORE IT IS APPLIED
    (review, #2924). Another build's erase only leaves a marker, applied at
    this build's next pass; until then a query must not answer from those
    rows. Read-only (`_reader`'s connection: a missing `forgot` is none)."""
    try:
        done = {r[0] for r in con.execute("SELECT marker FROM forgot")}
    except sqlite3.OperationalError:
        done = set()
    paths: set[str] = set()
    names: set[str] = set()
    for n, sid, p in _forget_markers(drop_old=False):
        if n not in done:
            names.add(f"{sid}.jsonl")
            if p:
                paths.add(p)
    return paths, names


def _erased(p: str, gone: tuple[set[str], set[str]]) -> bool:
    return p in gone[0] or os.path.basename(p) in gone[1]


def _scrub(full: str, sessions: list[tuple[str, str | None]], markers: list[str]) -> None:
    """Delete these sessions' rows from this stamp's index at `full`, scrubbed,
    recording `markers` as applied (`forget`). Raises when the rows could not
    be deleted; a checkpoint that readers block is left pending instead."""
    con = sqlite3.connect(full, timeout=30.0, isolation_level=None)
    try:
        con.execute("CREATE TABLE IF NOT EXISTS forgot (marker TEXT PRIMARY KEY)")
        _scrub_with(con, sessions, markers)
        if not _checkpoint(con):
            _mark_pending(os.path.basename(full), "checkpoint")
    finally:
        con.close()


def _scrub_with(con: sqlite3.Connection, sessions: list[tuple[str, str | None]],
                markers: list[str]) -> None:
    names = {f"{sid}.jsonl" for sid, _p in sessions}
    paths = {p for _sid, p in sessions if p}
    con.execute("PRAGMA secure_delete=ON")
    con.execute("BEGIN IMMEDIATE")
    try:
        scrubbing = _secure_delete(con)
        for fid, p in con.execute("SELECT id, path FROM files").fetchall():
            if p in paths or os.path.basename(p) in names:
                _drop_file(con, fid)
                con.execute("DELETE FROM files WHERE id=?", (fid,))
        if not scrubbing:
            # A sqlite without secure-delete (< 3.44) leaves the words in the
            # segments behind delete markers: one merge rewrites them without.
            con.execute("INSERT INTO docs(docs) VALUES('optimize')")
        con.executemany("INSERT OR IGNORE INTO forgot VALUES (?)", [(m,) for m in markers])
        con.execute("COMMIT")
    except BaseException:
        if con.in_transaction:
            con.execute("ROLLBACK")
        raise


def _checkpoint(con: sqlite3.Connection) -> bool:
    """A TRUNCATE checkpoint waiting at most `_CHECKPOINT_WAIT_MS` on readers;
    True when it completed (the WAL is empty)."""
    con.execute(f"PRAGMA busy_timeout={_CHECKPOINT_WAIT_MS}")
    try:
        busy = con.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
    except sqlite3.OperationalError:
        return False
    finally:
        con.execute("PRAGMA busy_timeout=30000")
    return not (busy and busy[0])


def _unlink(fname: str) -> bool:
    """Delete one index file and its WAL/SHM; True when none is left."""
    full = os.path.join(tasks_store.STATE_DIR, fname)
    left = False
    for suffix in ("", "-wal", "-shm"):
        try:
            os.unlink(full + suffix)
        except FileNotFoundError:
            pass
        except OSError:
            left = True
    return not left


def _unlink_or_mark(fname: str) -> None:
    if not _unlink(fname):
        _mark_pending(fname, "unlink")


def _markers() -> list[tuple[str, str, str]]:
    """`(marker file, index file, what)` for every pending entry on THIS
    stamp's index; another stamp's are its own processes' to redo."""
    out = []
    try:
        names = os.listdir(tasks_store.STATE_DIR)
    except OSError:
        return out
    current = os.path.basename(path())
    for n in names:
        if not n.startswith(current + _PENDING_TAG):
            continue
        what = n[len(current + _PENDING_TAG):].split("-", 1)[0]
        if what in ("checkpoint", "unlink"):
            out.append((n, current, what))
    return out


def _read_pending() -> dict[str, str]:
    """index file -> what is pending for it ("unlink" outranks "checkpoint")."""
    out: dict[str, str] = {}
    for _marker, index, what in _markers():
        if out.get(index) != "unlink":
            out[index] = what
    return out


def _mark_pending(fname: str, what: str) -> None:
    marker = f"{fname}{_PENDING_TAG}{what}-{os.getpid()}-{time.time_ns()}"
    try:
        fd = os.open(os.path.join(tasks_store.STATE_DIR, marker), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        os.close(fd)
    except OSError:
        logger.warning("tasks search: could not record a pending scrub", exc_info=True)


def _redo_pending() -> None:
    """Finish what an earlier `forget` could not on this stamp's index: delete
    it where it could not be deleted, checkpoint it where a reader blocked the
    checkpoint. Each marker is removed only after its own work is done, so one
    written meanwhile stays; an index that cannot be opened stays pending.
    Run after every pass, every forget and at startup. Never raises."""
    try:
        state = tasks_store.STATE_DIR
        done: dict[str, bool] = {}
        for marker, index, what in sorted(_markers(), key=lambda m: m[2] != "unlink"):
            if what not in done:
                full = os.path.join(state, index)
                if what == "unlink" or not os.path.exists(full):
                    done[what] = _unlink(index)
                elif done.get("unlink"):
                    done[what] = True  # deleted above
                else:
                    try:
                        con = sqlite3.connect(full, timeout=1.0, isolation_level=None)
                        try:
                            done[what] = _checkpoint(con)
                        finally:
                            con.close()
                    except sqlite3.Error:
                        done[what] = False
            if done[what]:
                try:
                    os.unlink(os.path.join(state, marker))
                except OSError:
                    pass
    except Exception:  # noqa: BLE001 - retried at the next pass
        logger.debug("tasks search: pending scrub failed", exc_info=True)


def _catch_up() -> None:
    """At startup, on its own thread: apply other builds' erases to this
    stamp's index (only one that exists: nothing is created here) and finish
    what a previous process left pending. Waits for a pass, which would do
    the same as it starts and ends."""
    try:
        with _LOCK:
            _redo_pending()  # before the open: a pending unlink may be unreadable
            _drop_stale_own()
            if os.path.exists(path()):
                con = _connect()
                try:
                    _apply_forgets(con)
                except sqlite3.Error:
                    con.close()
                    con = None
                    _unlink_or_mark(os.path.basename(path()))
                finally:
                    if con is not None:
                        con.close()
            _redo_pending()
    except Exception:  # noqa: BLE001 - the next pass does it
        logger.debug("tasks search: startup catch-up failed", exc_info=True)


def redo_pending() -> threading.Thread | None:
    """Startup (`routers/tasks.warm`): `_catch_up` on a daemon thread, so the
    first listing never waits for it. None when there is nothing to do."""
    try:
        state = tasks_store.STATE_DIR
        mine = os.path.basename(path()) + _PENDING_TAG
        if not os.path.isdir(state) or not (_own_stale() or any(
                n.startswith(_FORGET_PREFIX) or n.startswith(mine) for n in os.listdir(state))):
            return None
    except OSError:
        return None
    thread = threading.Thread(target=_catch_up, name="tasks-search-catch-up", daemon=True)
    thread.start()
    return thread


# --------------------------------------------------------------------- query


def _phrase(q: str) -> str:
    return '"' + q.replace('"', '""') + '"'


def fold(text: str) -> str:
    """Lower-cased with combining marks stripped (NFD): the client's `fold`,
    so a token parsed here is spelled as the page spells it."""
    decomposed = unicodedata.normalize("NFD", text)
    return "".join(c for c in decomposed if not unicodedata.category(c).startswith("M")).lower()


_TOKEN = re.compile(r'"([^"]*)"?|(\S+)')


def parse_query(q: str) -> list[str]:
    """The tokens of a search, folded: whitespace-separated words, a `"quoted
    run"` (an unclosed quote runs to the end) as one phrase with its inner
    whitespace collapsed. Cut at `MAX_QUERY` characters. Includes short ones:
    `lookup_tokens` is what drops them. Duplicates collapse the page's way
    (`parseSearch`): `deploy deploy` is one token, `deploy "deploy"` two —
    the page sends both and reads a hit's indexes as ITS positions."""
    out: list[str] = []
    seen: set[str] = set()
    for phrase, word in _TOKEN.findall((q or "")[:MAX_QUERY]):
        token = fold(_WS.sub(" ", phrase).strip() if phrase else word)
        spelled = ('"' if phrase else "") + token
        if token and spelled not in seen:
            seen.add(spelled)
            out.append(token)
    return out


def lookup_tokens(q: str) -> list[str]:
    """The tokens the index can answer: three characters or more, at most
    `MAX_TOKENS` of them. Never reorders or merges what the page sent (it
    already dropped short tokens), so a hit's token indexes are the page's
    own; a token sent twice (a word and its quoted twin) is LOOKED UP once
    (`_query`) and answered at both positions."""
    return [t for t in parse_query(q) if len(t) >= MIN_QUERY][:MAX_TOKENS]


def snippet(highlighted: str) -> str:
    """~`SNIPPET_CHARS` of one line around the first match, from a body FTS5
    `highlight()` marked with `_HL_OPEN`/`_HL_CLOSE`. Whitespace collapsed,
    markers dropped, an ellipsis where either end was cut.

    Collapses only a window around the mark, never the whole body: a long
    reply collapsed whole was most of a busy query's time."""
    mark = max(0, highlighted.find(_HL_OPEN))
    lo_raw = max(0, mark - 8 * _SNIPPET_LEAD)
    hi_raw = mark + 4 * SNIPPET_CHARS
    clipped_front, clipped_back = lo_raw > 0, hi_raw < len(highlighted)
    text = _WS.sub(" ", highlighted[lo_raw:hi_raw]).strip()
    at = text.find(_HL_OPEN)
    if at < 0:
        at = 0
    plain_before = text[:at].replace(_HL_OPEN, "").replace(_HL_CLOSE, "")
    plain = text.replace(_HL_OPEN, "").replace(_HL_CLOSE, "")
    at = len(plain_before)
    lo = max(0, at - _SNIPPET_LEAD)
    hi = min(len(plain), lo + SNIPPET_CHARS)
    lo = max(0, min(lo, hi - SNIPPET_CHARS))
    out = plain[lo:hi].strip()
    return (("…" if lo > 0 or clipped_front else "") + out
            + ("…" if hi < len(plain) or clipped_back else ""))


_MD_FENCE = re.compile(r"^\s*(```|~~~).*$")
_MD_TABLE_RULE = re.compile(r"^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$")
_MD_LEAD = re.compile(r"^\s*(#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)+")
_MD_IMAGE = re.compile(r"!\[([^\]]*)\]\([^)]*\)")
_MD_LINK = re.compile(r"\[([^\]]+)\]\([^)]*\)")
_MD_BOLD = re.compile(r"(\*\*|__)(?=\S)(.+?)(?<=\S)\1")
_MD_ITALIC = re.compile(r"(?<![\w*])([*_])(?=\S)(.+?)(?<=\S)\1(?![\w*])")


def plain(text: str) -> str:
    """Markdown SYNTAX taken off a message for its snippet — headings' #s,
    bold and italic markers, backticks, table pipes and `|---|` rule rows,
    list bullets and quote marks at a line's start, `[text](url)` → text —
    so a result line reads as words ("OpenVPN now", not "## OpenVPN now").
    The index keeps the raw text (a search for `**` still finds it); the
    snippet is marked AFTER this, so its marks land on these words (D1608)."""
    out: list[str] = []
    for line in (text or "").split("\n"):
        if _MD_FENCE.match(line) or _MD_TABLE_RULE.match(line):
            continue
        line = _MD_LEAD.sub("", line)
        if line.lstrip().startswith("|"):
            line = " ".join(cell.strip() for cell in line.strip().strip("|").split("|"))
        line = _MD_IMAGE.sub(r"\1", line)
        line = _MD_LINK.sub(r"\1", line)
        line = _MD_BOLD.sub(r"\2", line)
        line = _MD_ITALIC.sub(r"\2", line)
        out.append(line.replace("`", ""))
    return "\n".join(out)


def _mark_first(body: str, tokens: list[str]) -> str:
    """`body` with its first match of any token wrapped in the highlight
    markers `snippet` centres on — matched the way the index does (folded case
    and accents), mapped back to `body`'s own characters. Plain lower-casing
    first, which finds nearly every match; the per-character fold only for a
    body whose match hides behind an accent."""
    lowered = body.lower()
    if len(lowered) == len(body):
        hits = [(at, at + len(t)) for t in tokens if (at := lowered.find(t)) >= 0]
        if hits:
            start, end = min(hits)
            return body[:start] + _HL_OPEN + body[start:end] + _HL_CLOSE + body[end:]
    parts: list[str] = []
    origin: list[int] = []
    for i, ch in enumerate(body):
        f = ch.lower() if ch < "\x80" else fold(ch)
        parts.append(f)
        origin.extend([i] * len(f))
    origin.append(len(body))
    folded = "".join(parts)
    hits = [(at, at + len(t)) for t in tokens if (at := folded.find(t)) >= 0]
    if not hits:
        return body
    start, end = min(hits)
    start, end = origin[start], origin[min(end, len(origin) - 1)]
    return body[:start] + _HL_OPEN + body[start:end] + _HL_CLOSE + body[end:]


def query(q: str, keys_by_path: dict[str, str],
          limit: int = 500) -> tuple[list[dict], bool, bool]:
    """`(hits, ready, error)`. `hits` is `[{key, snippet, count, tokens}]`, one
    per task whose conversation holds at least one of `lookup_tokens(q)`:
    `tokens` the indexes of those it holds, `count` how many of its messages
    hold ALL of those (when they never meet in one message, how many hold
    any: what `task_messages` lists), `snippet` from
    the newest such message, else the newest holding any. Ordered by tokens
    held, then newest; every such task is returned, and only the first
    `limit` carry a snippet (the rest: `snippet` "", no role/at/anchor), so a
    cap never hides a match from the page's AND (review, #2924). Tasks a
    forget marker names that this index has not applied yet answer nothing
    (`_unapplied`). `ready` is
    False when the file cannot be read yet (absent, schema not there); `error`
    when the query itself failed.

    `keys_by_path` is the listing's own map (`routers/tasks._collect`: the
    transcript each task was filed on → its key): a file that is not a task's,
    or is the stub twin of one, answers nothing."""
    if not lookup_tokens(q) or not keys_by_path:
        return [], True, False
    try:
        con = _reader()
        if con is None:
            return [], False, False
        try:
            tokens = lookup_tokens(q)
            # One read transaction: the rowids the token SELECTs pick and the
            # snippets the last one reads them by come from the same snapshot,
            # so a pass committing between them cannot hand one task's
            # snippet to a reused rowid saved for another.
            con.execute("BEGIN")
            return _query(con, tokens, keys_by_path, limit), True, False
        finally:
            con.close()
    except sqlite3.Error:
        # A locked, corrupt or FTS5-less sqlite: the page still has its own
        # filter, so the transcript half answers nothing, and says it failed.
        logger.warning("tasks search: query failed", exc_info=True)
        return [], True, True


def search(q: str, keys_by_path: dict[str, str], limit: int = 500) -> list[dict]:
    """`query`'s hits alone."""
    return query(q, keys_by_path, limit)[0]


def _query(con: sqlite3.Connection, tokens: list[str], keys_by_path: dict[str, str],
           limit: int) -> list[dict]:
    """Aggregated in SQLite, never row by row in Python: a common token ("the")
    matches most messages, and walking those rows here cost 0.3 to 0.9 s per
    query on the owner's machine; grouped by file it is one row per task."""
    gone = _unapplied(con)
    paths = {f: p for f, p in con.execute("SELECT id, path FROM files") if not _erased(p, gone)}
    phrases = [_phrase(t) for t in tokens]
    # Which tokens each task's conversation holds, and its newest message
    # holding any (the order key, and the snippet's fallback).
    held: dict[int, list[int]] = {}
    newest: dict[int, int] = {}
    looked: dict[str, list[tuple[int, int]]] = {}  # one lookup per distinct token
    for i, phrase in enumerate(phrases):
        if phrase not in looked:
            looked[phrase] = con.execute(
                "SELECT file_id, MAX(rowid) FROM docs WHERE docs MATCH ? GROUP BY file_id",
                (phrase,)).fetchall()
        for f, last in looked[phrase]:
            if keys_by_path.get(paths.get(f, "")) is None:
                continue
            held.setdefault(f, []).append(i)
            newest[f] = max(newest.get(f, 0), last)
    if not held:
        return []
    # Per held set, the messages holding ALL of it: how many (the why line's
    # "· N messages") and the newest (the snippet). A task whose tokens never
    # meet in one message falls back to its newest message holding any.
    count: dict[int, int] = {}
    best = dict(newest)
    groups: dict[tuple[int, ...], set[int]] = {}
    for f, idx in held.items():
        groups.setdefault(tuple(idx), set()).add(f)
    for idx, files in groups.items():
        match = " AND ".join(dict.fromkeys(phrases[i] for i in idx))
        for f, n, last in con.execute(
                "SELECT file_id, COUNT(*), MAX(rowid) FROM docs WHERE docs MATCH ? GROUP BY file_id",
                (match,)):
            if f in files:
                count[f] = n
                best[f] = last
    # …and a task whose tokens never meet in one message counts every message
    # holding any of them: what its accordion lists (`task_messages`).
    for idx, files in groups.items():
        if len(idx) < 2 or all(f in count for f in files):
            continue
        match = " OR ".join(dict.fromkeys(phrases[i] for i in idx))
        for f, n in con.execute(
                "SELECT file_id, COUNT(*) FROM docs WHERE docs MATCH ? GROUP BY file_id", (match,)):
            if f in files and f not in count:
                count[f] = n
    # Most tokens held first (a task whose conversation holds every token is
    # the likeliest answer, and `limit` must never cut it for one holding a
    # single common word), then newest.
    order = sorted(held, key=lambda f: (-len(held[f]), -newest[f]))
    # EVERY TASK HOLDING A TOKEN IS ANSWERED (review, #2924): the page ANDs
    # tokens over this answer, so a task left out would read as a non-match
    # and be hidden. `limit` cuts only the snippets, the costly part: a hit
    # past it carries its tokens and count, and no line.
    lined = order[:limit]
    # Plain bodies, marked here (`_mark_first`): FTS5's `highlight()` re-reads
    # each body through the tokenizer and was 80% of a busy query's time.
    rows: dict[int, tuple[str, str, float, str]] = {}
    ids = [best[f] for f in lined]
    for i in range(0, len(ids), 500):
        part = ids[i:i + 500]
        marks = ",".join("?" * len(part))
        for rowid, body, raw, role, when, anchor in con.execute(
                f"SELECT rowid, body, raw, role, at, anchor FROM docs WHERE rowid IN ({marks})", part):
            rows[rowid] = (raw or body, role or "", float(when or 0), anchor or "")
    out = []
    for n, f in enumerate(order):
        body, role, when, anchor = rows.get(best[f], ("", "", 0.0, "")) if n < limit else ("", "", 0.0, "")
        out.append({"key": keys_by_path[paths[f]],
                    "snippet": snippet(_mark_first(plain(body), [tokens[i] for i in held[f]])) if body else "",
                    "count": count.get(f, 0),
                    "tokens": held[f],
                    # Who said the snippet's message, when, and the turn the
                    # chat can land on (`msg=`) — the result row's preview line.
                    "role": role, "at": when, "anchor": anchor})
    return out


def task_messages(q: str, path: str, limit: int = 200) -> tuple[list[dict], int, bool, bool]:
    """`(messages, total, ready, error)`: ONE task's messages (its transcript
    at `path`) holding every token its conversation holds — or, when no one
    message holds them all, every message holding any, most tokens first —
    newest first among equals: `[{role, at, snippet, anchor, tokens}]`, at
    most `limit`, and how many there are in all (the same number as the
    task's hit `count`). The Tasks page's search accordion asks it when a
    result row is expanded (D1608)."""
    if not lookup_tokens(q) or not path:
        return [], 0, True, False
    try:
        con = _reader()
        if con is None:
            return [], 0, False, False
        try:
            con.execute("BEGIN")
            tokens = lookup_tokens(q)
            found = con.execute("SELECT id FROM files WHERE path=?", (path,)).fetchone()
            if found is None or _erased(path, _unapplied(con)):
                return [], 0, True, False
            held: dict[int, list[int]] = {}
            looked: dict[str, list[tuple[int]]] = {}  # one lookup per distinct token
            for i, token in enumerate(tokens):
                if token not in looked:
                    looked[token] = con.execute(
                        "SELECT rowid FROM docs WHERE docs MATCH ?"
                        " AND rowid IN (SELECT id FROM msgs WHERE file_id=?)",
                        (_phrase(token), found[0])).fetchall()
                for (rowid,) in looked[token]:
                    held.setdefault(rowid, []).append(i)
            # The messages holding EVERY token this conversation holds (the
            # hit's `count`); when those never meet in one message, every
            # message holding any, most tokens first (`_query` counts the same).
            have = len({i for idx in held.values() for i in idx})
            full = [r for r in held if len(held[r]) == have]
            order = sorted(full or held, key=lambda r: (-len(held[r]), -r))
            page = order[:limit]
            out: list[dict] = []
            for i in range(0, len(page), 500):
                part = page[i:i + 500]
                marks = ",".join("?" * len(part))
                got = {r[0]: (r[2] or r[1], *r[3:]) for r in con.execute(
                    f"SELECT rowid, body, raw, role, at, anchor FROM docs WHERE rowid IN ({marks})", part)}
                for rowid in part:
                    body, role, when, anchor = got.get(rowid, ("", "", 0, ""))
                    out.append({"role": role or "", "at": float(when or 0),
                                "snippet": snippet(_mark_first(plain(body), [tokens[j] for j in held[rowid]])),
                                "anchor": anchor or "", "tokens": held[rowid]})
            return out, len(order), True, False
        finally:
            con.close()
    except sqlite3.Error:
        logger.warning("tasks search: task messages failed", exc_info=True)
        return [], 0, True, True


def reset() -> None:
    """Forget this process's state (tests, `routers/tasks.reset_cache`). Waits
    for a running pass so it cannot write into the next test's directory."""
    global _thread, _built, _failed, _last_pass, _progress, _pruned, _own_checked, _unfinished
    with _STATE:
        _unfinished = False  # no resumed pass may start behind the join
        thread = _thread
    if thread is not None:
        thread.join(30)
    with _STATE:
        _thread = None
        _built = False
        _failed = False
        _last_pass = 0.0
        _progress = (0, 0)
        _pruned = False
        _own_checked = False
        _unfinished = False
    _MARKER_CACHE.clear()
