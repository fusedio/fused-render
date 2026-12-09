"""Full-text search over every task's CONVERSATION, kept across restarts.

WHY THIS EXISTS (2026-12-09, task-search). The Tasks page's search box filters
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
that offset. A file that grew and still holds those bytes there is read from
the offset only; anything else (shrunk, or rewritten so those bytes differ) is
re-indexed whole, which costs one file. Only those bytes are checked: a rewrite
that keeps them and does not shrink the file reads as an append, and its
earlier rows stay. Claude Code only appends to a transcript, so that is the
trade for never re-reading a whole file to compare it.

THE FILE IS A CACHE, like `tasks_index`: per-stamp name in the global state
dir (`tasks-search-<stamp>.sqlite`), the stamp hashing the package version, this
module's source and `tasks_store`'s (the strip lives there), so a change to
what is extracted is a fresh file, never stale rows. Delete it and the next
search rebuilds it in the background.

LAZY. Nothing happens at startup. The first search starts a background build
and is answered from whatever the file already holds, with `building: true`
until this process's first full pass completes. Later searches start a cheap
incremental pass when the last one is more than `FRESH_AFTER_SEC` old.

SQLite FTS5 with the `trigram` tokenizer: any substring of three or more
characters matches, case-insensitively, which is the same contract as the
client's own filter (`taskMatches`: case-folded substring).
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
from pathlib import Path

from fused_render import __version__, tasks_store

logger = logging.getLogger(__name__)

_PREFIX = "tasks-search-"
_SUFFIX = ".sqlite"
_KEEP_OTHERS = 2
_MAX_AGE_S = 14 * 86400

#: A query shorter than this has no trigram to look up: FTS5's trigram
#: tokenizer matches nothing below three characters.
MIN_QUERY = 3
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

_WS = re.compile(r"\s+")
# C0 controls but tab and newlines: never prose, and \x02/\x03 are the
# highlight markers `snippet` splits on, so indexed text must not carry them.
_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f]")
_HL_OPEN, _HL_CLOSE = "\x02", "\x03"

_LOCK = threading.Lock()  # one pass at a time in this process
_STATE = threading.Lock()  # guards the fields below
_thread: threading.Thread | None = None
_built = False  # this process finished one full pass
_failed = False  # the last pass raised (cleared by the next one that ends)
_last_pass = 0.0  # monotonic end of the last pass
_progress = (0, 0)  # (files done, files seen) of the running or last pass
_stamp: str | None = None
_pruned = False


def _has(line: bytes, needles: tuple[bytes, ...]) -> bool:
    return any(n in line for n in needles)


def _fingerprint() -> str:
    global _stamp
    if _stamp is not None:
        return _stamp
    parts = [__version__]
    for mod in (tasks_store, sys.modules[__name__]):
        try:
            parts.append(inspect.getsource(mod))
        except (OSError, TypeError):
            parts.append(getattr(mod, "__name__", repr(mod)))
    _stamp = hashlib.blake2b("\n".join(parts).encode("utf-8"), digest_size=8).hexdigest()
    return _stamp


def path() -> str:
    return os.path.join(tasks_store.STATE_DIR, f"{_PREFIX}{_fingerprint()[:16]}{_SUFFIX}")


def _prune() -> None:
    """Once per process: drop other stamps' files beyond the newest
    `_KEEP_OTHERS`, and any older than 14 days. Never raises."""
    global _pruned
    if _pruned:
        return
    _pruned = True
    try:
        state = tasks_store.STATE_DIR
        current = os.path.basename(path())
        others = []
        for name in os.listdir(state):
            if name.startswith(_PREFIX) and name.endswith(_SUFFIX) and name != current:
                try:
                    others.append((os.stat(os.path.join(state, name)).st_mtime, name))
                except OSError:
                    continue
        others.sort(reverse=True)
        cutoff = time.time() - _MAX_AGE_S
        for i, (mtime, name) in enumerate(others):
            if i < _KEEP_OTHERS and mtime >= cutoff:
                continue
            for suffix in ("", "-wal", "-shm"):
                try:
                    os.unlink(os.path.join(state, name + suffix))
                except OSError:
                    pass
    except Exception:  # noqa: BLE001 - housekeeping must never matter
        logger.debug("tasks search: prune failed", exc_info=True)


def _connect() -> sqlite3.Connection:
    os.makedirs(tasks_store.STATE_DIR, exist_ok=True)
    con = sqlite3.connect(path(), timeout=30.0, isolation_level=None,
                          check_same_thread=False)
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA synchronous=NORMAL")
    con.execute("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)")
    con.execute(
        "CREATE TABLE IF NOT EXISTS files ("
        " id INTEGER PRIMARY KEY, path TEXT UNIQUE NOT NULL,"
        " size INTEGER NOT NULL, mtime_ns INTEGER NOT NULL,"
        " offset INTEGER NOT NULL, guard BLOB NOT NULL)")
    # One row per message. `file_id` rides UNINDEXED in the FTS row so a query
    # groups by file without a join; `msgs` is its indexed twin, for deleting
    # one file's rows without scanning the whole table.
    con.execute(
        "CREATE VIRTUAL TABLE IF NOT EXISTS docs USING fts5("
        " body, file_id UNINDEXED, tokenize='trigram case_sensitive 0')")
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
    _prune()
    return con


def _reader() -> sqlite3.Connection | None:
    """A READ-ONLY connection for a query, or None when the file is not ready
    (absent, schema not created yet, or stamped by another derivation). Never
    writes: no pragma, no CREATE, no prune, no write lock — a search must not
    contend with the pass filling the file, nor create it."""
    p = path()
    if not os.path.exists(p):
        return None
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


def line_text(line: bytes) -> str:
    """One raw JSONL line's conversation text, or "". Screened before parsing:
    see the module docstring."""
    if _has(line, _TOOL_RESULT) or _has(line, _SIDECHAIN):
        return ""
    if _has(line, _USER):
        kind = "user"
    elif _has(line, _ASSISTANT) and _has(line, _TEXT):
        kind = "assistant"
    else:
        return ""
    try:
        obj = json.loads(line)
    except ValueError:
        return ""
    if not isinstance(obj, dict):
        return ""
    text = _user_text(obj) if kind == "user" else _assistant_text(obj)
    return _CONTROL.sub("", text).strip()


# ------------------------------------------------------------------- indexing


def _file_texts(p: str, start: int) -> tuple[list[str], int, bytes] | None:
    """Read `p` from `start` to its last newline: the texts found, the new
    offset, and the guard bytes before it. None when the file is unreadable."""
    texts: list[str] = []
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
                        text = line_text(line)
                        if text:
                            texts.append(text)
                offset += cut + 1
                rest = data[cut + 1:]
            fh.seek(max(0, offset - _GUARD))
            guard = fh.read(offset - max(0, offset - _GUARD))
    except OSError:
        return None
    return texts, offset, guard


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


def _index_one(con: sqlite3.Connection, p: str, size: int, mtime_ns: int) -> bool:
    """Bring one file's rows up to date. Inside the caller's write transaction,
    and re-reads the file's row there, so two processes sharing the file can
    never both append the same bytes. True when it wrote anything."""
    row = con.execute("SELECT id, size, mtime_ns, offset, guard FROM files WHERE path=?",
                      (p,)).fetchone()
    start = 0
    file_id = None
    if row is not None:
        file_id, old_size, old_mtime, offset, guard = row
        if old_size == size and old_mtime == mtime_ns:
            return False
        if size >= offset and _read_guard(p, offset) == bytes(guard):
            start = offset  # an append (or a touch): read the new bytes only
        else:
            _drop_file(con, file_id)  # shrunk or rewritten: index it again
    read = _file_texts(p, start)
    if read is None:
        return False
    texts, offset, guard = read
    if file_id is None:
        file_id = con.execute(
            "INSERT INTO files (path, size, mtime_ns, offset, guard) VALUES (?,?,?,?,?)",
            (p, size, mtime_ns, offset, guard)).lastrowid
    else:
        con.execute("UPDATE files SET size=?, mtime_ns=?, offset=?, guard=? WHERE id=?",
                    (size, mtime_ns, offset, guard, file_id))
    for text in texts:
        rowid = con.execute("INSERT INTO msgs (file_id) VALUES (?)", (file_id,)).lastrowid
        con.execute("INSERT INTO docs (rowid, body, file_id) VALUES (?,?,?)",
                    (rowid, text, file_id))
    return True


def sync() -> int:
    """One pass over every transcript on the machine; returns how many files
    it (re)indexed. Synchronous: the background thread runs it, and tests
    call it directly."""
    global _built, _failed, _last_pass, _progress
    with _LOCK:
        started = time.monotonic()
        paths = tasks_store.transcripts()
        with _STATE:
            _progress = (0, len(paths))
        con = _connect()
        wrote = 0
        try:
            known = {p: fid for fid, p in con.execute("SELECT id, path FROM files")}
            pending = 0
            con.execute("BEGIN IMMEDIATE")
            for i, p in enumerate(paths):
                try:
                    st = os.stat(p)
                except OSError:
                    continue
                if _index_one(con, p, st.st_size, st.st_mtime_ns):
                    wrote += 1
                    pending += 1
                if pending >= _COMMIT_EVERY:
                    con.execute("COMMIT")
                    con.execute("BEGIN IMMEDIATE")
                    pending = 0
                with _STATE:
                    _progress = (i + 1, len(paths))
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
        with _STATE:
            _built = True
            _failed = False
            _last_pass = time.monotonic()
        if wrote:
            logger.info("tasks search: indexed %d of %d transcripts in %.2fs",
                        wrote, len(paths), time.monotonic() - started)
        return wrote


def _run() -> None:
    global _thread, _failed, _last_pass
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


def ensure_fresh() -> None:
    """Start a background pass unless one is running or the last one is
    younger than `FRESH_AFTER_SEC`. Never waits."""
    global _thread
    with _STATE:
        if _thread is not None:
            return
        if (_built or _failed) and time.monotonic() - _last_pass < FRESH_AFTER_SEC:
            return
        _thread = threading.Thread(target=_run, name="tasks-search", daemon=True)
        _thread.start()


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


# --------------------------------------------------------------------- query


def _phrase(q: str) -> str:
    return '"' + q.replace('"', '""') + '"'


def snippet(highlighted: str) -> str:
    """~`SNIPPET_CHARS` of one line around the first match, from a body FTS5
    `highlight()` marked with `_HL_OPEN`/`_HL_CLOSE`. Whitespace collapsed,
    markers dropped, an ellipsis where either end was cut."""
    text = _WS.sub(" ", highlighted).strip()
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
    return ("…" if lo > 0 else "") + out + ("…" if hi < len(plain) else "")


def query(q: str, keys_by_path: dict[str, str],
          limit: int = 500) -> tuple[list[dict], bool, bool]:
    """`(hits, ready, error)`: `[{key, snippet}]` for the tasks whose
    conversation contains `q`; whether the file could be read at all (absent,
    or schema not there yet, is not ready); whether the query itself failed.

    `keys_by_path` is the listing's own map (`routers/tasks._collect`: the
    transcript each task was filed on → its key): a file that is not a task's,
    or is the stub twin of one, answers nothing. One hit per task, its snippet
    from the NEWEST message that matched. Empty below `MIN_QUERY` characters."""
    q = (q or "").strip()
    if len(q) < MIN_QUERY or not keys_by_path:
        return [], True, False
    try:
        con = _reader()
        if con is None:
            return [], False, False
        try:
            # One read transaction: the rowids the first SELECT picks and the
            # snippets the second reads them by come from the same snapshot,
            # so a pass committing between them cannot hand one task's
            # snippet to a reused rowid saved for another.
            con.execute("BEGIN")
            return _query(con, _phrase(q), keys_by_path, limit), True, False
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


def _query(con: sqlite3.Connection, match: str, keys_by_path: dict[str, str],
           limit: int) -> list[dict]:
    rows = con.execute(
        "SELECT f.path, MAX(d.rowid) FROM docs d JOIN files f ON f.id = d.file_id"
        " WHERE docs MATCH ? GROUP BY d.file_id", (match,)).fetchall()
    chosen: dict[int, str] = {}
    for p, rowid in sorted(rows, key=lambda r: -r[1]):
        key = keys_by_path.get(p)
        if key is not None:
            chosen[rowid] = key
            if len(chosen) >= limit:
                break
    hits: list[tuple[int, dict]] = []
    ids = list(chosen)
    for i in range(0, len(ids), 500):
        part = ids[i:i + 500]
        marks = ",".join("?" * len(part))
        for rowid, body in con.execute(
                f"SELECT rowid, highlight(docs, 0, '{_HL_OPEN}', '{_HL_CLOSE}')"
                f" FROM docs WHERE docs MATCH ? AND rowid IN ({marks})",
                (match, *part)):
            hits.append((rowid, {"key": chosen[rowid], "snippet": snippet(body)}))
    # Newest match first: the order is a courtesy (the client filters by key),
    # but it keeps `limit` cutting the oldest conversations.
    return [hit for _rowid, hit in sorted(hits, key=lambda h: -h[0])]


def reset() -> None:
    """Forget this process's state (tests, `routers/tasks.reset_cache`). Waits
    for a running pass so it cannot write into the next test's directory."""
    global _thread, _built, _failed, _last_pass, _progress, _pruned
    with _STATE:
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
