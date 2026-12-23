"""Carry an app folder's Claude sessions along when the folder is moved.

Claude Code keys its session store by working directory: a session run in
`/A/app` lives at `~/.claude/projects/-A-app/<id>.jsonl` (every non-alphanumeric
character of the cwd becomes `-`), and `claude --resume <id>` looks only in the
bucket for the cwd it is started from. Move `/A/app` to `/B/app` and every
conversation about the app is still on disk and unreachable from the app: the
Tasks list is empty, "continue in terminal" finds nothing, resume fails.

`relocate(old_root, new_root)` moves every transcript whose recorded cwd is
`old_root` or a directory under it into the bucket for the corresponding path
under `new_root`, rewriting the `cwd` field on the way so the readers that
trust it (routers/claude_sessions.py, the Home row) see the new path, and
carries each transcript's side directory (`<id>/`, tool results) with it. The
caller is `app_fused_dir._ensure_meta`, at the one moment the move is known:
the `.fused/meta.json` witness disagreeing with the live path (D548, SPEC §47).

What decides membership is the TRANSCRIPT'S OWN `cwd` LINE, never the bucket
name. The bucket name is a lossy encoding — `-A-app-` prefixes the bucket for
`/A/app-old` (a sibling that did not move) as well as `/A/app/sub` — and one
bucket can hold transcripts from two cwds that collide under the munge. So the
bucket names are only used to shortlist directories worth opening; each file
is then read for its first `cwd` and moved only when that cwd is under
`old_root`. A transcript with no `cwd` line at all is not a match and not a
blocker: it belongs to nothing we can name.

A transcript is left where it is when the session is RUNNING — a process is
appending to that path and moving it from under it would split the
conversation. Running is either a live entry in `~/.claude/sessions/` (pid
checked, those files go stale) or `session_liveness.transcript_turn_open` saying
a turn is in flight. Those count as `pending`, and `complete` is False, so the
caller leaves the witness in place and the next open tries again.

When the destination already has a transcript of the same id, the destination
wins and the source is left alone (not pending): a copy-on-resume has already
carried it, and the live continuation is the one at the new path. A source that
vanishes mid-run (a concurrent relocate got there first) is done, not failed.

Deliberately NOT touched: the `projects` map in `~/.claude.json` (the CLI owns
that file — claude_config/mcp.py), `~/.claude/history.jsonl` (cosmetic prompt
history), and `file-history/` / `todos/` (keyed by session id, so a cwd move
does not affect them). A bucket's `memory/` folder and any other unknown entry
move only when the destination has no file of that name; nothing is ever
overwritten.

Best-effort, like everything on the render path: nothing here raises. The
roots are module attributes resolved at call time so tests can point them at a
temp tree instead of the machine's real store.
"""
from __future__ import annotations

import json
import logging
import os
import re
import shutil
import time
import urllib.parse

from fused_render import _platform, session_liveness
from fused_render.agent_backends import roots

logger = logging.getLogger(__name__)

#: Claude Code's projects dir (CLAUDE_CONFIG_DIR wins where set —
#: `agent_roots.claude_dir`), module-level for the tests that pass a tmp
#: root. `relocate` with no explicit dirs walks every backend's root
#: (docs/COPILOT_BACKEND.md D15: a Copilot session's fused transcript moves
#: within fused's own root, same bucket rule).
CLAUDE_DIR = roots.claude_dir()
PROJECTS_DIR = os.path.join(CLAUDE_DIR, "projects")
#: Claude Code's registry of live interactive sessions: one `<pid>.json` per
#: process with `pid`, `sessionId` and `cwd`. Entries outlive their process.
#: The Copilot host writes the same shape under its own root.
SESSIONS_DIR = os.path.join(CLAUDE_DIR, "sessions")

#: How far into a transcript to look for its `cwd` before giving up. The field
#: is on the first user/assistant record, which sits behind a handful of
#: housekeeping lines (mode, permission-mode, file-history-snapshot).
_HEAD_LINES = 64


def munge(path: str) -> str:
    """A cwd's bucket name under `~/.claude/projects` — Claude Code's own rule,
    the same one `claude_agent/agent.py._munge` uses."""
    return re.sub(r"[^A-Za-z0-9]", "-", os.path.abspath(path))


def _norm(path: str) -> str:
    return os.path.normcase(os.path.abspath(path))


def _under(path: str, root: str) -> str | None:
    """`path` relative to `root` ("" for root itself), or None when `path` is
    not `root` and not inside it. A directory boundary, not a string prefix:
    `/A/app-old` is not under `/A/app`."""
    ap, ar = os.path.abspath(path), os.path.abspath(root)
    if not _platform.is_within(ap, ar):
        return None
    if not _platform.is_within(ap, ar, strict=True):
        return ""
    return ap[len(ar.rstrip(os.sep)) + 1:]


def transcript_cwd(path: str) -> str | None:
    """The first `cwd` a transcript records, or None if none in the head."""
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            for _ in range(_HEAD_LINES):
                line = f.readline()
                if not line:
                    break
                if '"cwd"' not in line:
                    continue
                try:
                    obj = json.loads(line)
                except ValueError:
                    continue
                cwd = obj.get("cwd") if isinstance(obj, dict) else None
                if isinstance(cwd, str) and cwd:
                    return cwd
    except OSError:
        pass
    return None


def _live_session_ids(sessions_dir: str) -> set:
    """Session ids with a registry entry whose process is still alive."""
    live = set()
    try:
        names = os.listdir(sessions_dir)
    except OSError:
        return live
    for name in names:
        if not name.endswith(".json"):
            continue
        try:
            with open(os.path.join(sessions_dir, name), encoding="utf-8") as f:
                entry = json.load(f)
        except (OSError, ValueError):
            continue
        if not isinstance(entry, dict):
            continue
        pid, sid = entry.get("pid"), entry.get("sessionId")
        if not isinstance(pid, int) or not isinstance(sid, str):
            continue
        if _pid_alive(pid):
            live.add(sid)
    return live


def _pid_alive(pid: int) -> bool:
    """Is the process still going. Mirrors `templates/shared/procutil.pid_alive`
    (which server code may not import, D166). A probe that cannot answer says
    alive: the cost of a wrong "alive" is a deferred move, the cost of a wrong
    "gone" is a split conversation."""
    try:
        _platform.probe_pid(pid)
    except ProcessLookupError:
        return False
    except OSError:
        pass  # alive but not ours (EPERM) — still alive
    return True


def _path_rewrites(old_root: str, new_root: str) -> list:
    """Compiled (pattern, replacement) pairs repointing `old_root` wherever a
    transcript spells it.

    Two spellings, because a session's identity is more than its `cwd`: the
    leading `<live-app-state>` block that tells the claude template WHICH pane
    a chat was opened on carries the file as a plain path (`entry`) and inside
    a percent-encoded `_file=` url — leave those behind and a migrated session
    lists under the folder but opens the dead path, and the file's own list
    can never match it. Tool records (`cwd` fields, file_path arguments, …)
    use the plain spelling and are repointed by the same pair.

    Anchored on a boundary so `/A/app` never rewrites the sibling
    `/A/app-old`: the next character must end the path or start a deeper
    segment, in whichever alphabet the spelling uses.
    """
    from fused_render._view_url_codec import canonical_fs_path

    old = os.path.abspath(old_root).rstrip(os.sep)
    new = os.path.abspath(new_root).rstrip(os.sep)
    # The shell writes its canonical form into urls and app-state blocks; on
    # POSIX it is the abspath spelling itself (deduped below).
    cold, cnew = canonical_fs_path(old), canonical_fs_path(new)
    plain = rb'(?=$|[/\\"\'\s?&#)\],:;])'
    pairs = [
        (old, new, plain),
        (cold, cnew, plain),
        # A JSON string escapes some characters, so a path can have another
        # spelling inside the very lines being rewritten.
        (json.dumps(old)[1:-1], json.dumps(new)[1:-1],
         rb'(?=$|["\'\s?&#)\],:;]|\\\\)'),
        (urllib.parse.quote(cold, safe=""), urllib.parse.quote(cnew, safe=""),
         rb'(?=$|[%"\\&#?])'),
        (urllib.parse.quote(old, safe=""), urllib.parse.quote(new, safe=""),
         rb'(?=$|[%"\\&#?])'),
    ]
    out, seen = [], set()
    for o, n, tail in pairs:
        ob, nb = o.encode("utf-8"), n.encode("utf-8")
        if ob == nb or ob in seen:
            continue
        seen.add(ob)
        # `sub` reads the replacement as a template: a backslash in the
        # destination would be an escape (or a raised re.error), so it is
        # doubled to mean itself literally.
        out.append((re.compile(re.escape(ob) + tail), nb.replace(b"\\", b"\\\\")))
    return out


def _cwd_rewrites(old: str, new: str) -> list:
    """`_path_rewrites`' shape for ONE chat leaving a folder that stays where
    it is (`move_session`): only the `cwd` fields that name `old` itself. Any
    other mention of it (`old/notes.md`) is still true."""
    ob, nb = (json.dumps(os.path.abspath(p), ensure_ascii=False).encode("utf-8") for p in (old, new))
    return [(re.compile(rb'("cwd"\s*:\s*)' + re.escape(ob)), rb"\1" + nb.replace(b"\\", b"\\\\"))]


def _rewrite_cwd(src: str, dst: str, old_root: str, new_root: str, rewrites: list | None = None) -> None:
    """Copy `src` to `dst`, repointing every spelling of `old_root` (or what
    `rewrites` names).

    Only a line that mentions the old path is touched; everything else —
    unparseable lines included — is copied byte for byte, so a transcript
    that did not need rewriting is not reformatted on the way past. The
    replacement is textual, not structural, on purpose: the old path appears
    in `cwd` fields, app-state blocks, tool arguments and tool output alike,
    and every one of them is stale for the same reason. Path bytes contain
    nothing JSON escapes (`re.escape` guards the pattern side), so a valid
    line stays valid.
    """
    if rewrites is None:
        rewrites = _path_rewrites(old_root, new_root)
    tmp = dst + ".tmp"
    with open(src, "rb") as fin, open(tmp, "wb") as fout:
        for raw in fin:
            for pattern, replacement in rewrites:
                raw = pattern.sub(replacement, raw)
            fout.write(raw)
    os.replace(tmp, dst)


def _move_aside(src: str, dst: str) -> bool:
    """Move a side entry (a transcript's `<id>/` dir, `memory/`, anything
    else in a bucket) unless the destination already has one. True if `src`
    is gone afterwards."""
    if not os.path.exists(src):
        return True
    if os.path.exists(dst):
        return False
    try:
        os.rename(src, dst)
    except OSError:
        shutil.move(src, dst)
    return True


def _candidate_buckets(projects_dir: str, old_root: str) -> list:
    """Bucket dirs that COULD hold a transcript from under `old_root` — the
    exact bucket and every one its munge prefixes. A shortlist only; the
    transcripts inside decide (module docstring)."""
    stem = munge(old_root)
    try:
        names = os.listdir(projects_dir)
    except OSError:
        return []
    return [os.path.join(projects_dir, n) for n in names
            if n == stem or n.startswith(stem + "-")]


def held_sessions(old_root: str) -> list:
    """The ids of the sessions under `old_root` that `relocate` would leave
    where they are right now: a live CLI holds them, or a turn is open in
    them. A caller that cannot record a pending move for later (a canvas
    clone has no `.fused/meta.json`, and must never get one: the push would
    ship it) asks this first and refuses the move instead. Same criteria as
    `relocate`, same roots; a racing turn that starts after this answer is
    still left pending by `relocate` itself."""
    session_dirs = [r for _b, r in roots.sessions_roots(SESSIONS_DIR)]
    live: set = set()
    for sd in session_dirs:
        live |= _live_session_ids(sd)
    now = time.time()
    held = []
    for _b, projects_dir in roots.projects_roots(PROJECTS_DIR):
        for bucket in _candidate_buckets(projects_dir, old_root):
            try:
                names = sorted(os.listdir(bucket))
            except OSError:
                continue
            for name in names:
                if not name.endswith(".jsonl"):
                    continue
                src = os.path.join(bucket, name)
                cwd = transcript_cwd(src)
                if not cwd or _under(cwd, old_root) is None:
                    continue
                sid = name[:-len(".jsonl")]
                try:
                    if sid in live or session_liveness.transcript_turn_open(
                            src, now, interrupt_closes=False):
                        held.append(sid)
                except OSError:
                    held.append(sid)
    return held


def relocate(old_root: str, new_root: str, *, projects_dir: str | None = None,
             sessions_dir: str | None = None) -> dict:
    """Move every Claude session recorded under `old_root` to its place under
    `new_root`. Returns `{"moved": [ids], "pending": [ids], "complete": bool}`;
    `complete` is False only when a transcript that belongs to the app could
    not be moved (running, or an OS error) and should be retried later.
    """
    # ONE root when the caller names it (tests, and a caller that knows which
    # backend it is moving); every backend's root otherwise, with the live
    # set read across every registry — a session is live whichever CLI holds it.
    explicit = bool(projects_dir or sessions_dir)
    project_dirs = ([projects_dir or PROJECTS_DIR] if explicit
                    else [r for _b, r in roots.projects_roots(PROJECTS_DIR)])
    session_dirs = ([sessions_dir or SESSIONS_DIR] if explicit
                    else [r for _b, r in roots.sessions_roots(SESSIONS_DIR)])
    moved, pending = [], []
    live: set = set()
    for sd in session_dirs:
        live |= _live_session_ids(sd)
    now = time.time()
    for projects_dir in project_dirs:
        for bucket in _candidate_buckets(projects_dir, old_root):
            try:
                names = sorted(os.listdir(bucket))
            except OSError:
                continue
            targets = {}
            held = []  # this bucket's own pending — tidy is decided per bucket
            for name in names:
                if not name.endswith(".jsonl"):
                    continue
                src = os.path.join(bucket, name)
                cwd = transcript_cwd(src)
                rel = _under(cwd, old_root) if cwd else None
                if rel is None:
                    continue  # another cwd's transcript sharing the bucket, or no cwd
                sid = name[:-len(".jsonl")]
                new_cwd = os.path.join(new_root, rel) if rel else new_root
                target = os.path.join(projects_dir, munge(new_cwd))
                targets[target] = new_cwd
                dst = os.path.join(target, name)
                if sid in live:
                    held.append(sid)
                    logger.info("session %s is live; leaving its transcript at %s", sid, src)
                    continue
                try:
                    # `interrupt_closes=False` — the strict reading, every user row
                    # a turn: a reader who just pressed stop or typed `/model` in an
                    # INTERACTIVE session is still at that prompt, and this is the
                    # one caller where a wrong "not mid-turn" moves a file out from
                    # under a live CLI.
                    if session_liveness.transcript_turn_open(
                            src, now, interrupt_closes=False):
                        held.append(sid)
                        logger.info("session %s is mid-turn; leaving %s", sid, src)
                        continue
                    if _norm(target) == _norm(bucket):
                        # A rename the munge cannot see (`my_app` -> `my-app`):
                        # same bucket, so the file stays and only its cwd lines
                        # move. Nothing else to carry.
                        _rewrite_cwd(src, src, old_root, new_root)
                        moved.append(sid)
                        continue
                    if os.path.exists(dst):
                        # A copy-on-resume already carried it; the continuation
                        # at the new path is the live one.
                        logger.info("session %s already at %s; source left alone", sid, dst)
                        continue
                    os.makedirs(target, exist_ok=True)
                    _rewrite_cwd(src, dst, old_root, new_root)
                    os.remove(src)
                    _move_aside(os.path.join(bucket, sid), os.path.join(target, sid))
                    moved.append(sid)
                except FileNotFoundError:
                    continue  # a concurrent relocate got there first
                except OSError:
                    held.append(sid)
                    logger.debug("moving session %s failed", sid, exc_info=True)
            pending.extend(held)
            # Whatever else the bucket held (memory/, unknown files) follows the
            # transcripts when they all went to one place and NO transcript is
            # left behind — one still there (live, or another cwd's under the
            # same munge) may own that memory too, so it stays with it.
            if len(targets) == 1 and not held:
                target = next(iter(targets))
                try:
                    left = os.listdir(bucket)
                    if any(n.endswith(".jsonl") for n in left):
                        continue
                    for name in left:
                        if name.endswith(".tmp"):
                            continue
                        _move_aside(os.path.join(bucket, name), os.path.join(target, name))
                    if not os.listdir(bucket):
                        os.rmdir(bucket)
                except OSError:
                    logger.debug("tidying bucket %s failed", bucket, exc_info=True)
    return {"moved": moved, "pending": pending, "complete": not pending}


def _carried(src: str, dst: str, rewrites: list) -> bool:
    """Does `dst` open with everything `src` holds, line for line as rewritten:
    a move cut short between its copy and its delete?"""
    with open(src, "rb") as fin, open(dst, "rb") as there:
        for raw in fin:
            for pattern, replacement in rewrites:
                raw = pattern.sub(replacement, raw)
            if there.readline() != raw:
                return False
    return True


def move_session(session_id: str, old_cwd: str, new_cwd: str) -> bool:
    """Move ONE session from folder `old_cwd`, which stays, to `new_cwd` (a web
    chat to its site's folder, D1816). True when nothing of it is left to
    move; False when it is running, or a write failed: ask again later. The
    copy is whole before the source goes, so the transcript is never lost."""
    live: set = set()
    for _b, sessions_dir in roots.sessions_roots(SESSIONS_DIR):
        live |= _live_session_ids(sessions_dir)
    done = True
    for _b, projects_dir in roots.projects_roots(PROJECTS_DIR):
        bucket = os.path.join(projects_dir, munge(old_cwd))
        target = os.path.join(projects_dir, munge(new_cwd))
        src = os.path.join(bucket, session_id + ".jsonl")
        dst = os.path.join(target, session_id + ".jsonl")
        if not os.path.isfile(src):
            continue
        cwd = transcript_cwd(src)
        if not cwd or _norm(cwd) != _norm(old_cwd):
            continue  # another folder's chat sharing the bucket's name
        try:
            if session_id in live or session_liveness.transcript_turn_open(
                    src, time.time(), interrupt_closes=False):
                done = False
                continue
            rewrites = _cwd_rewrites(old_cwd, new_cwd)
            if os.path.exists(dst):
                # Carried already: the one there wins (`relocate`). The source
                # goes only when the other holds all of it.
                if not _carried(src, dst, rewrites):
                    continue
            else:
                os.makedirs(target, exist_ok=True)
                _rewrite_cwd(src, dst, old_cwd, new_cwd, rewrites)
            os.remove(src)
            _move_aside(os.path.join(bucket, session_id), os.path.join(target, session_id))
        except FileNotFoundError:
            continue  # a concurrent move got there first
        except OSError:
            done = False
            logger.debug("moving session %s failed", session_id, exc_info=True)
    return done
