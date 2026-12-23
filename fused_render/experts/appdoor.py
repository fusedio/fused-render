"""The app door for experts (docs/experts.md §18): `fused.bots` on an app page lists the experts beside the
bots and gives one a message.

A message lands in the expert's MAIN chat, marked as from the app, in the mode that chat runs in (Auto at first):
into its live session when there is one, else a start that continues the recorded main session, the way the
Bots page's own chat sends. The page then reads that one turn as the events a bot's turn has (`user`, `note`,
`approval`, `done`, `error`, `system "Stopped"`), which this module makes from the session's transcript and the
run's permission cards. A turn is kept in memory only, like the bots' side keeps nothing for an app: after a
server restart an open turn reads as ended.
"""
from __future__ import annotations

import json
import logging
import os
import re
import threading
import time

from fused_render import claude_spawn
from fused_render.experts import chat, paths, store

logger = logging.getLogger(__name__)

DESC_MAX = 240
#: How long a sent message may take to show as an open turn (a live host drains its inbox on a timer; a fresh
#: start spawns the CLI) before the turn counts as one that never began.
START_GRACE_S = 45
WATCH_S = 1.0
#: A turn counts as over once its run has read closed for this long: the reply's last transcript row may land
#: just after the run's own closing row, and it is read again before the result is made.
CLOSE_SETTLE_S = 1.0
WATCH_MAX_S = 3 * 3600
TURNS_KEEP = 200
FILES_DIR = "files"

_LOCK = threading.RLock()
_TURNS: dict[str, Turn] = {}
_STARTING: set[str] = set()  # homes whose app turn is being started


class Refused(Exception):
    """The send or stop cannot be taken now: the route answers 409 with `reason` (`busy` | `ended` |
    `unavailable`), as the bots' door does."""

    def __init__(self, reason: str, message: str):
        super().__init__(message)
        self.reason = reason


class Turn:
    def __init__(self, spec_id: str, home: str, addr: str, run_id: str, session: str, line: int):
        self.spec_id, self.home, self.addr, self.run_id = spec_id, home, addr, run_id
        self.session, self.line = session, line
        self.events: list[dict] = []
        self.held = ""  # the newest reply text: a note once a later one follows it, the result when the turn ends
        self.cards: dict[str, bool] = {}  # permission request id -> answered
        self.began = False
        self.closed_at = 0.0  # when the run first read closed (CLOSE_SETTLE_S)
        self.stopped = False
        self.finished = False
        self.at = time.time()
        self.sent_at = self.at  # the app's newest message (START_GRACE_S runs from it)

    def emit(self, role: str, text: str, **more) -> None:
        self.events.append({"seq": len(self.events) + 1, "role": role, "text": text, "ts": time.time(),
                            "via": {"kind": "app", "addr": self.addr}, **more})


def _agent():
    return claude_spawn.load_agent()


def _stamp(key: str, text: str) -> str:
    return f'[Message from the app "{key}" through fused.bots, not typed by the user]\n{text}'


def _main_open(home: str, main: str) -> bool:
    """A turn is open in the main chat's session (a breakout beside it, or a learning run, is not it)."""
    return bool(main) and any(main in r["sessions"] for r in store.live_runs(home))


def busy(home: str) -> bool:
    """The expert cannot take an app's message now: its main chat is mid-turn, or an app's turn is still going."""
    home = os.path.normpath(home)
    with _LOCK:
        if home in _STARTING or any(t.home == home and not t.finished for t in _TURNS.values()):
            return True
    return _main_open(home, str(chat.load(home).get("main") or ""))


def row(s: store.Expert) -> dict:
    """One `fused.bots` row, in the bots' row shape (`bots/routes._app_bot`) with `kind: "expert"`. Withheld like a
    bot's: memory, skills, the inbox, its folder and its home. `owner` names the app that owns it
    (experts/owned.py), None for the user's own. Raises on an unreadable home."""
    st = chat.load(s.home)
    last = chat.last(s.home, st["main"] or (st["folded"][-1]["session_id"] if st["folded"] else ""))
    working = busy(s.home)
    return {"id": s.id, "name": s.name, "kind": "expert", "preset": None,
            "description": " ".join(s.about.split())[:DESC_MAX],
            "status": "running" if working else "idle", "busy": working, "task": "", "note": "",
            "step": 0, "waitingOn": None, "model": None, "effort": None, "face": s.face,
            "hidden": False, "pinned": bool(st.get("pinned")),
            "updated": (last or {}).get("at") or 0, "owner": {"app_id": s.app} if s.app else None}


def roster() -> list[dict]:
    """One `fused.bots` row per expert (`row`)."""
    out = []
    for s in store.all():
        try:
            out.append(row(s))
        except Exception:
            logger.debug("expert roster row failed", exc_info=True)
    return out


# -------------------------------------------------------------------- send ---
def _mode(agent, session: str) -> str:
    """The approvals mode a START of the main chat names: what the app recorded for the session, else Auto (the
    mode an expert's chat opens in, docs §3). A message into a live session names none, which leaves the mode
    the user has it in alone (`agent._send` applies a mode only when given one)."""
    try:
        with open(agent._state_file(*agent.SESSION_SETTINGS), encoding="utf-8") as fh:
            got = (json.load(fh).get(session) or {}).get("permission")
        got = agent._agent_roots.canonical_permission_mode(got)
        if got in agent.PERMISSION_MODES:
            return got
    except (OSError, ValueError, AttributeError, TypeError):
        pass
    return "auto"


def _lines(path: str) -> int:
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return sum(1 for _ in f)
    except OSError:
        return 0


def _save(home: str, call: str, decoded: list) -> list[str]:
    """Store a send's files under the home's untracked `.expert/files/<call>/` and answer their paths."""
    if not decoded:
        return []
    folder = os.path.join(home, paths.APP_DIR, FILES_DIR, call)
    os.makedirs(folder, exist_ok=True)
    out = []
    for name, data, _preview in decoded:
        safe = re.sub(r"[^\w.\- ]+", "_", os.path.basename(str(name))).strip(" .") or "attachment"
        path, n = os.path.join(folder, safe), 1
        while True:
            try:
                with open(path, "xb") as f:  # never an earlier send's file: the expert was given that path
                    f.write(data)
                break
            except FileExistsError:
                path, n = os.path.join(folder, f"{n}-{safe}"), n + 1
        out.append(path)
    return out


def _with_files(text: str, saved: list[str]) -> str:
    line = "Attached (read them with your file tools): " + ", ".join(saved) if saved else ""
    return (text + "\n\n" if text and line else text) + line


def send(spec: store.Expert, key: str, text: str, decoded: list, addr: str = "") -> dict:
    """Give the expert an app's message: a new turn (`addr` empty), or a follow-up into the app's own turn while
    it is still going. Raises `Refused`. Answers `{addr, started, files}`."""
    agent = _agent()
    home = os.path.normpath(spec.home)
    with _LOCK:
        if addr:
            t = _TURNS.get(addr)
            if t is None or t.spec_id != spec.id:
                raise Refused("ended", "that turn has ended; send a new message to start another task")
            _advance(t)
            if t.finished:
                raise Refused("ended", "that turn has ended; send a new message to start another task")
            saved = _save(home, addr.split(":", 1)[-1], decoded)
            msg = _stamp(key, _with_files(text, saved))
            res = agent._send(t.run_id, msg)
            if isinstance(res, dict) and res.get("respawn") and t.session:
                # The expert's settings changed since the host spawned (its effort, which the CLI takes at spawn
                # only): `_send` ended that host, and the follow-up continues the same session on a new one,
                # which the turn follows from here (`_advance` reads `run_id` each time).
                res = claude_spawn.spawn_helper(home, msg, _mode(agent, t.session), session_id=t.session,
                                                model=spec.model, effort=spec.effort,
                                                backend=spec.backend or "claude", expert=f"{spec.id}:main")
                if isinstance(res, dict) and res.get("run_id") and not res.get("error"):
                    t.run_id, res = str(res["run_id"]), {"sent": True}
            if not (isinstance(res, dict) and res.get("sent")):
                raise Refused("ended", "that turn has ended; send a new message to start another task")
            t.emit("user", text)
            # Taken, not yet picked up: the turn must not close on the reply before it (the start's own grace).
            t.began, t.closed_at, t.sent_at = False, 0.0, time.time()
            return {"addr": addr, "started": False, "files": [os.path.basename(p) for p in saved]}

        if home in _STARTING or any(t.home == home and not t.finished for t in _TURNS.values()):
            raise Refused("busy", "busy with another app's message")
        main = str(chat.load(home).get("main") or "")
        if _main_open(home, main):
            raise Refused("busy", "busy in its chat")
        _STARTING.add(home)  # held while the session starts, which happens outside the lock (a start can be slow)
    try:
        call = time.strftime("%Y%m%d-%H%M%S") + "-" + os.urandom(3).hex()
        addr = f"{key}:{call}"
        saved = _save(home, call, decoded)
        msg = _stamp(key, _with_files(text, saved))
        run_id = str((agent._live_host(home, main) or {}).get("run_id") or "") if main else ""
        line = _lines(chat.transcript(home, main)) if main else 0
        session = main
        if run_id:
            res = agent._send(run_id, msg)
            if not (isinstance(res, dict) and res.get("sent")):
                run_id = ""  # the host went, or wants a fresh spawn: start it, which continues the same session
        if not run_id:
            # The expert's own model and effort (its settings; `_start` pins them for the key as well).
            res = claude_spawn.spawn_helper(home, msg, _mode(agent, main), session_id=main, model=spec.model,
                                            effort=spec.effort, backend=spec.backend or "claude",
                                            expert=f"{spec.id}:main")
            if res.get("error") or not res.get("run_id"):
                raise Refused("unavailable", str(res.get("error") or "the expert's chat could not start"))
            # A resume may name no id of its own (it answers to the one it resumed): the main session stands.
            run_id, session = str(res["run_id"]), str(res.get("session_id") or main)
            if session != main:
                chat.record_start(spec.id, "main", session)
                line = 0
        t = Turn(spec.id, home, addr, run_id, session, line)
        t.emit("user", text)
        with _LOCK:
            for old in sorted(_TURNS.values(), key=lambda x: x.at)[:max(0, len(_TURNS) - TURNS_KEEP)]:
                if old.finished:
                    _TURNS.pop(old.addr, None)
            _TURNS[addr] = t
    finally:
        with _LOCK:
            _STARTING.discard(home)
    threading.Thread(target=_watch, args=(t,), daemon=True, name="expert-app-turn").start()
    return {"addr": addr, "started": True, "files": [os.path.basename(p) for p in saved]}


# ------------------------------------------------------------------ follow ---
def _card_text(agent, perm: dict) -> str:
    tool = str(perm.get("tool") or "")
    inp = perm.get("input") if isinstance(perm.get("input"), dict) else {}
    if tool == getattr(agent, "ANSWERABLE_TOOL", "AskUserQuestion"):
        qs = inp.get("questions")
        first = qs[0] if isinstance(qs, list) and qs and isinstance(qs[0], dict) else {}
        return " ".join(str(first.get("question") or "").split()) or "It asked a question in its chat."
    try:
        detail = agent._tool_detail(tool, inp)
    except Exception:  # noqa: BLE001 - a line we cannot make: the tool's name alone
        detail = ""
    return " ".join(f"{tool} {detail}".split()) or "It asked to approve a step in its chat."


def _advance(t: Turn) -> None:
    """Bring the turn's events up to now. Called under `_LOCK`, by its watcher and by every read."""
    if t.finished:
        return
    agent = _agent()
    run_dir = os.path.join(agent.RUNS, t.run_id)
    try:
        is_open = bool(agent._alive(run_dir) and agent._turn_state(run_dir)[0])
    except Exception:  # noqa: BLE001 - a run we cannot read is not open
        is_open = False
    if not t.session:
        # An agent that mints its own session id names it once the CLI speaks.
        try:
            with open(os.path.join(run_dir, "meta.json"), encoding="utf-8") as fh:
                t.session = str(agent._run_own_session(run_dir, json.load(fh)) or "")
        except Exception:  # noqa: BLE001
            t.session = ""
        if t.session:
            chat.record_start(t.spec_id, "main", t.session)
    # Read after the open check: a reply written before the turn closed is in this read.
    taken = False
    if t.session:
        msgs, t.line = chat.messages(chat.transcript(t.home, t.session), t.line)
        for m in msgs:
            if m["role"] != "assistant":
                # Something the user typed into the chat while the app's turn was going: what follows answers
                # them, so the app's turn ends with what it has. The app's own lines and the app's task updates
                # (tasks._tell) are not that.
                if not m["text"].startswith(("[Message from the app ", "[Task update from the app",
                                             "[Request interrupted")):
                    taken = True
                    break
                continue
            t.began = True
            if t.held:
                t.emit("note", t.held)
            t.held = m["text"]
    try:
        cards = agent._permissions(run_dir)
    except Exception:  # noqa: BLE001
        cards = []
    for p in cards:
        pid, answered = str(p.get("id") or ""), bool(p.get("decision"))
        if not pid or float(p.get("created_at") or 0) < t.at - 1:
            continue  # a card of an earlier turn on the same session host
        if pid not in t.cards and not answered:
            # A question card too: both wait on the user at the Mac, never on the app's next message.
            t.emit("approval", _card_text(agent, p))
        elif t.cards.get(pid) is False and answered:
            t.emit("note", "Answered in its chat.")
        t.cards[pid] = answered
    if taken:
        t.finished = True
        if t.stopped:
            t.emit("system", "Stopped")
        elif t.held:
            t.emit("done", t.held, summary="", artifacts=[])
        else:
            t.emit("error", "The user took over the expert's chat before it replied.", trace=True)
        return
    if is_open:
        t.began, t.closed_at = True, 0.0
        return
    if not t.began and not t.stopped and time.time() - t.sent_at < START_GRACE_S:
        return  # sent, not picked up yet
    if not t.closed_at:
        t.closed_at = time.time()
    if time.time() - t.closed_at < CLOSE_SETTLE_S:
        return  # the next read takes a reply row that landed after the close
    t.finished = True
    if t.stopped:
        t.emit("system", "Stopped")
    elif t.held:
        t.emit("done", t.held, summary="", artifacts=[])
    else:
        err = ""
        try:
            err = str(agent._poll(t.run_id, inbox=False).get("error") or "")
        except Exception:
            logger.debug("expert app turn: no error to read", exc_info=True)
        t.emit("error", err or "The expert ended without a reply; its chat has the details.", trace=True)


def _watch(t: Turn) -> None:
    """Follow the turn to its end whether or not the page keeps reading, so a later turn the user starts in the
    same chat is never read as this one."""
    deadline = time.time() + WATCH_MAX_S
    while time.time() < deadline:
        time.sleep(WATCH_S)
        try:
            with _LOCK:
                _advance(t)
                if t.finished:
                    return
        except Exception:
            logger.debug("expert app turn: read failed", exc_info=True)
    with _LOCK:
        if not t.finished:
            t.finished = True
            t.emit("error", "The expert was still working after three hours; its chat has the rest.", trace=True)


def events(spec: store.Expert, addr: str, since: int = 0) -> tuple[list[dict], bool]:
    """The turn's events after `since`, and whether it is still going. An unknown turn reads as ended."""
    with _LOCK:
        t = _TURNS.get(addr)
        if t is None or t.spec_id != spec.id:
            return [], False
        _advance(t)
        return [dict(e) for e in t.events if e["seq"] > since], not t.finished


def stop(spec: store.Expert, addr: str) -> None:
    """Stop the turn only while it is this app's and still going; the session stays up for the chat."""
    with _LOCK:
        t = _TURNS.get(addr)
        if t is None or t.spec_id != spec.id:
            raise Refused("busy", "that task is not running")
        _advance(t)
        if t.finished:
            raise Refused("busy", "that task is not running")
        t.stopped = True
        run_id = t.run_id
    _agent()._cancel(run_id)
