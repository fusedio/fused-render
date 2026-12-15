"""What a canvas's next learning run reads: the conversations that happened there, and the notes tasks sent.

A conversation (the resident's own chat, or a task on the canvas) is a record in the resident's state, never a
copy: `sources[session id] = {path, line, kind, title, at, waiting}`: its transcript, the lines already learned
from, and whether it has grown since. A note is a file in `inbox/` (`<stamp>-<6 hex>.md`, a `# Note from …` line,
then its text), written when a task calls `character_note`.
"""
from __future__ import annotations

import os
import re
import secrets
import time

from fused_render.characters import paths, store, transcripts
from fused_render.characters import home as hm

NOTE_MAX = 2000
_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]*\.md$")


def _not_a_conversation(sid: str) -> bool:
    """A breakout (a side chat off a task): its words are a detour of a conversation that is learned from
    itself."""
    try:
        from fused_render import tasks_store

        return bool(tasks_store.is_breakout(sid))
    except Exception:  # noqa: BLE001 — cannot tell: it is a conversation
        return False


def _already_read(d: dict, p: str) -> int:
    """Where a NEW conversation's reading starts: after the lines it shares with one already known in the same
    folder (a fork begins as a copy of its parent), else 0."""
    folder = os.path.dirname(p)
    best = 0
    for rec in list(d["sources"].values())[-20:]:
        other = rec.get("path") or ""
        if other != p and os.path.dirname(other) == folder:
            best = max(best, transcripts.shared_prefix(p, other))
    return best


def _folders(r: store.Resident) -> list[str]:
    """The transcript folders this resident learns from: its own chat's and its canvas's."""
    out = []
    for target in (r.home, str(r.place.get("dir") or "")):
        if target:
            try:
                out.append(os.path.dirname(transcripts.path(target, "x")))
            except Exception:  # noqa: BLE001
                pass
    return out


def note(r: store.Resident, sid: str, target: str, kind: str) -> None:
    """Conversation `sid` (`kind`: chat or task) had a clean turn: it waits for the canvas's next learning run."""
    def fn(d):
        rec = d["sources"].get(sid)
        if rec is None:
            p = transcripts.path(target, sid)
            if not os.path.isfile(p):
                return
            if _not_a_conversation(sid):
                return
            rec = d["sources"][sid] = {"path": p, "line": _already_read(d, p), "kind": kind, "title": ""}
        if not rec.get("title"):
            rec["title"] = transcripts.read(rec["path"], 10 ** 9)["title"]
        rec.update(at=time.time(), waiting=True)
    store.change_res_state(r, fn)


#: Conversations older than this when a canvas is first looked at are not picked up: the first learning run of a
#: canvas reads its recent past, not its whole history.
LOOKBACK_S = 14 * 86400
DISCOVER_MAX = 30
_SEEN: dict[str, float] = {}
DISCOVER_EVERY_S = 30.0


def discover(r: store.Resident, force: bool = False) -> None:
    """Find conversations nobody told us about. `note` runs when a page polls a finished turn; a task that ran
    with no page open (one the resident started, a scheduled one) is found here instead, by listing the two
    transcript folders this resident learns from: its own chat's and its canvas's. Cheap (two `listdir`s), and
    asked at most once every `DISCOVER_EVERY_S` per resident unless `force`."""
    now = time.time()
    if not force and now - _SEEN.get(r.id, 0.0) < DISCOVER_EVERY_S:
        return
    _SEEN[r.id] = now
    found: list[tuple[float, str, str, str]] = []
    state = store.res_state(r)
    known = state["sources"]
    live = {str((state.get("run") or {}).get("session") or "")}
    for target, kind in ((r.home, "chat"), (str(r.place.get("dir") or ""), "task")):
        if not target or not os.path.isdir(target):
            continue
        try:
            folder = os.path.dirname(transcripts.path(target, "x"))
            names = [n for n in os.listdir(folder) if n.endswith(".jsonl")]
        except Exception:  # noqa: BLE001 — no transcripts yet
            continue
        for n in names:
            sid, p = n[:-6], os.path.join(folder, n)
            try:
                mtime = os.path.getmtime(p)
            except OSError:
                continue
            rec = known.get(sid)
            if sid in live or now - mtime < 5:  # still being written: its turn end will be noted or found later
                continue
            if rec is None:
                if mtime >= max(r.created - LOOKBACK_S, 0):
                    found.append((mtime, sid, p, kind))
            elif not rec.get("waiting") and mtime > float(rec.get("at") or 0) + 1 \
                    and transcripts.grew(p, int(rec.get("line") or 0)):
                found.append((mtime, sid, p, rec.get("kind") or kind))
    if not found:
        return
    found.sort()

    def fn(d):
        for mtime, sid, p, kind in found[-DISCOVER_MAX:]:
            rec = d["sources"].get(sid)
            if rec is None:
                got = transcripts.read(p, 0)
                if not got["users"] or _not_a_conversation(sid):  # a helper's or an empty session; a breakout
                    continue
                rec = d["sources"][sid] = {"path": p, "line": _already_read(d, p), "kind": kind,
                                           "title": got["title"]}
            rec.update(at=mtime, waiting=True)
    store.change_res_state(r, fn)


def title(r: store.Resident, sid: str) -> str:
    rec = store.res_state(r)["sources"].get(sid) or {}
    # The newest thing the user typed names a chat turn better than the conversation's first words.
    got = transcripts.read(rec.get("path") or "", 0) if rec.get("path") else {"lines": []}
    last = next((ln[6:] for ln in reversed(got["lines"]) if ln.startswith("USER: ")), "")
    words = " ".join(last.split()) or rec.get("title") or "a chat"
    return words[:60] + "…" if len(words) > 60 else words


def add_note(r: store.Resident, head: str, text: str) -> str:
    """Write one note into the resident's inbox and return its file name."""
    name = time.strftime("%Y%m%d-%H%M%S") + "-" + secrets.token_hex(3) + ".md"
    hm.write_text(os.path.join(r.home, "inbox", name), f"# {head}\n\n{text.strip()[:NOTE_MAX]}\n")
    return name


def notes(r: store.Resident) -> list[dict]:
    """`[{name, title, text, at}]`, oldest first."""
    folder = os.path.join(r.home, "inbox")
    try:
        names = sorted(n for n in os.listdir(folder) if _NAME.match(n))
    except OSError:
        return []
    out = []
    for n in names:
        text = hm.read_text(os.path.join(folder, n))
        first, _, rest = text.partition("\n")
        try:
            at = os.path.getmtime(os.path.join(folder, n))
        except OSError:
            at = 0.0
        out.append({"name": n, "title": first.lstrip("# ").strip() or "Note", "text": rest.strip(), "at": at})
    return out


def conversations(r: store.Resident) -> list[dict]:
    """The conversations waiting to be learned from: `[{sid, path, line, kind, title, at}]`, oldest first."""
    discover(r)
    folders = _folders(r)
    state = store.res_state(r)
    # A record's transcript must be one of this resident's own (state.json is in a folder its session can write)
    # and still be there (Claude Code prunes old transcripts). A record that fails either stops waiting, except
    # while the clone folder is away (moved for a moment, pulled again): its transcripts cannot be told apart
    # from a stranger's then, so they are left out of the list and keep their mark for when it is back.
    mine = lambda rec: os.path.dirname(rec.get("path") or "") in folders  # noqa: E731
    there = os.path.isdir(str(r.place.get("dir") or ""))
    gone = [sid for sid, rec in state["sources"].items() if rec.get("waiting")
            and (not os.path.isfile(rec.get("path") or "") or (there and not mine(rec)))]
    if gone:
        def fn(d):
            for sid in gone:
                if sid in d["sources"]:
                    d["sources"][sid]["waiting"] = False
        state = store.change_res_state(r, fn)
    out = [{"sid": sid, **rec} for sid, rec in state["sources"].items()
           if rec.get("waiting") and mine(rec)]
    return sorted(out, key=lambda x: float(x.get("at") or 0))


def waiting(r: store.Resident) -> list[dict]:
    """Everything the next learning run of this canvas reads: `[{kind, title, at}]`, newest first."""
    items = [{"kind": c.get("kind") or "task", "title": c.get("title") or "a conversation", "at": c.get("at") or 0}
             for c in conversations(r)]
    items += [{"kind": "note", "title": n["title"], "at": n["at"]} for n in notes(r)]
    return sorted(items, key=lambda x: -float(x["at"] or 0))


def count(r: store.Resident) -> int:
    n = len(conversations(r))
    try:
        n += sum(1 for f in os.listdir(os.path.join(r.home, "inbox")) if _NAME.match(f))
    except OSError:
        pass
    return n


def lessons(c: store.Character, folder: str = "") -> list[dict]:
    """The lessons canvases sent up that wait for the cross-canvas run: `[{file, kind, canvas, at, text}]`
    (`kind` and `canvas`: the kind and the name of the place it came from), oldest first. `folder`: read another folder of lesson files instead (the ones already read)."""
    folder = folder or os.path.join(c.home, "lessons")
    try:
        names = sorted(n for n in os.listdir(folder) if _NAME.match(n))
    except OSError:
        return []
    out = []
    for n in names:
        text = hm.read_text(os.path.join(folder, n))
        first, _, rest = text.partition("\n")
        m = re.match(r"# Lessons from the (\w+) (.+?)(?: \(|$)", first)
        try:
            at = os.path.getmtime(os.path.join(folder, n))
        except OSError:
            at = 0.0
        out.append({"file": n, "kind": m.group(1) if m else "", "canvas": m.group(2) if m else "", "at": at,
                    "text": rest.strip()})
    return out
