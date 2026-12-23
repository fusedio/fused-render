"""THE CHAT A CALL TALKS TO (SPEC §58 BT-34/BT-35, D1791, D1792).

Answers on calls (`browser_call_answers`) and meeting notes
(`browser_call_notes`) both start a turn in the chat bound to the listening
tab — the chat whose session the tab's address carries (`chat=`, the host's
sync puts it on the view: `BrowserViews.view_state(vid)["chat"]`) — or, with
none, in a new chat started in the tab's profile folder and then bound to the
tab by its page (`call-chat` event → the host's `bindTabChat`).

THE TURN IS MARKED AS THE CALL'S. Its message begins with TAG; the chat's user
bubble draws that as a small "From the call" tag (frontend
`protocol/call-tag.ts`), so the history reads right, and the model reads it as
plain words.

EVERYTHING GOES THROUGH THE SERVER'S OWN /api/tasks DOORS (the bots' door,
`bots/bot._tasks_api`): `create`, `{key}/send`, the listing's row for the
status, `{key}/export?format=json` for the reply. The chat's normal tools and
approval rules apply: nothing here runs a tool or answers a card. `Chat` is
the one seam a test swaps.
"""
from __future__ import annotations

import logging
import os
import threading
import time
import weakref
from urllib.parse import quote

logger = logging.getLogger(__name__)

#: The first words of every message a call starts (the chat draws a tag).
TAG = "[From the call]"

#: Listing statuses: a turn is running; the chat waits on the person.
RUNNING = ("in_progress", "queued")
WAITING = ("needs_attention", "blocked")


class Chat:
    """The chat side over the server's /api/tasks routes (module docstring).
    Every method may raise RuntimeError with the server's sentence."""

    def api(self, method: str, path: str, body=None, timeout: float = 20):
        from fused_render.bots import bot as botmod

        return botmod._tasks_api(method, path, body, timeout)

    def row(self, ref: str) -> dict | None:
        """The listing's row for a session id (or a task key / entry id)."""
        if not ref:
            return None
        got = self.api("GET", "/api/tasks").get("tasks") or []
        for t in got:
            if not isinstance(t, dict):
                continue
            if ref in (str(t.get("session_id") or ""), str(t.get("key") or ""), str(t.get("entry_id") or "")):
                return t
        return None

    def status(self, session: str) -> str:
        """"running", "waiting" (on the person: a card, a question), "idle"
        or "missing"."""
        r = self.row(session)
        if r is None:
            return "missing"
        st = str(r.get("status") or "")
        if st in RUNNING:
            return "running"
        if st in WAITING and r.get("blocked_reason") in ("permission", "question"):
            return "waiting"
        return "idle"

    def send(self, session: str, text: str) -> None:
        self.api("POST", f"/api/tasks/{quote(session, safe='')}/send", {"text": text})

    def create(self, folder: str, title: str, text: str) -> str:
        """A new chat in `folder`, its first message `text`: the entry id
        (its session comes once the run starts, `session_for`)."""
        r = self.api("POST", "/api/tasks/create",
                     {"prompt": text, "target": folder, "title": title[:80], "permission_mode": "default"})
        return str(r.get("entry_id") or "")

    def session_for(self, entry_id: str) -> str:
        r = self.row(entry_id)
        return str((r or {}).get("session_id") or "")

    def reply_after(self, session: str, needle: str) -> str | None:
        """The chat's reply to the newest message of ours carrying `needle`
        (all assistant text after it), None while there is none yet."""
        try:
            turns = self.api("GET", f"/api/tasks/{quote(session, safe='')}/export?format=json",
                             timeout=40).get("turns") or []
        except RuntimeError:
            return None
        return reply_in(turns, needle)


def reply_in(turns: list, needle: str) -> str | None:
    """The assistant text after the LAST user turn that starts with TAG and
    carries `needle`; None when that turn is not there or has no reply yet."""
    at = -1
    for i, t in enumerate(turns):
        if isinstance(t, dict) and t.get("role") == "user":
            text = str(t.get("text") or "")
            if text.lstrip().startswith(TAG) and needle in text:
                at = i
    if at < 0:
        return None
    out = []
    for t in turns[at + 1:]:
        if not isinstance(t, dict):
            continue
        if t.get("role") == "user":
            break
        text = str(t.get("text") or "").strip()
        if text:
            out.append(text)
    return "\n\n".join(out) if out else None


def is_no_answer(text: str) -> bool:
    """The chat said it found nothing ("NO ANSWER", alone, maybe dotted)."""
    t = " ".join(str(text or "").split()).strip(" .!*_`\"'").upper()
    return t == "NO ANSWER" or t.startswith("NO ANSWER") and len(t) <= 16


# ---- the tab's window and chat ----------------------------------------------------------

#: view id -> weakref to its window (`BrowserViews`), kept past the switch so
#: an ended call's notes still reach the window's host. Newest last, bounded.
_OWNERS: dict = {}
_OWNERS_LOCK = threading.Lock()
MAX_OWNERS = 64
#: view id -> the chat last found bound to it (a closed tab's notes go there).
_CHATS: dict = {}


def remember_owner(owner, vid: str, chat=None) -> None:
    """Called when a tab starts listening (`browser_listen.start`), with the
    chat bound to it then."""
    try:
        ref = weakref.ref(owner)
    except TypeError:
        return
    with _OWNERS_LOCK:
        _OWNERS.pop(vid, None)
        _OWNERS[vid] = ref
        if isinstance(chat, str) and chat:
            _CHATS[vid] = chat
        while len(_OWNERS) > MAX_OWNERS:
            gone = next(iter(_OWNERS))
            _OWNERS.pop(gone)
            _CHATS.pop(gone, None)


def view_moved(was: str, owner, vid: str) -> None:
    """View ``was`` is ``owner``'s ``vid`` now (a reload, D1813): notes still
    being written find the window, under either id."""
    with _OWNERS_LOCK:
        if was in _OWNERS:
            _OWNERS[vid] = _OWNERS[was] = weakref.ref(owner)
        if was in _CHATS:
            _CHATS[vid] = _CHATS[was]


def owner_of(vid: str):
    with _OWNERS_LOCK:
        ref = _OWNERS.get(vid)
    return ref() if ref is not None else None


def _main(fn):
    """`fn()` on the tab host's thread (directly when already there)."""
    if threading.current_thread() is threading.main_thread():
        return fn()
    from fused_render import browser_engine

    return browser_engine.run_on_main(fn, 5.0)


def tab_chat(vid: str) -> str:
    """The chat bound to view `vid` now (its address's `chat=`), else the one
    last seen bound to it, else ""."""
    owner = owner_of(vid)
    chat = ""
    if owner is not None:
        try:
            st = _main(lambda: owner.view_state(vid))
            chat = str((st or {}).get("chat") or "")
        except Exception:  # noqa: BLE001 — no main thread (tests), a gone window
            chat = ""
    with _OWNERS_LOCK:
        if chat:
            _CHATS[vid] = chat
        return chat or _CHATS.get(vid, "")


def note_chat(vid: str, chat: str) -> None:
    if chat:
        with _OWNERS_LOCK:
            _CHATS[vid] = chat


def tab_shown(vid: str) -> bool:
    """Is view `vid` open and on screen?"""
    owner = owner_of(vid)
    if owner is None:
        return False
    try:
        st = _main(lambda: owner.view_state(vid))
    except Exception:  # noqa: BLE001
        return False
    return bool(st and st.get("shown"))


def tell(vid: str, event: dict, need_view: bool = True) -> None:
    """Send `event` to the window of view `vid` (its host routes it: to the
    tab's page, or the panel's live view). Any thread."""
    owner = owner_of(vid)
    if owner is None:
        return
    try:
        from fused_render import browser_engine

        browser_engine.post(owner, lambda: owner.enabled and (not need_view or owner.has_view(vid))
                            and owner._emit(event))
    except Exception:  # noqa: BLE001 — no AppKit (tests)
        pass


def profile_folder(profile) -> str:
    """Where a call's new chat starts and its files live: the tab's profile
    folder, else the browser folder."""
    try:
        from fused_render.shell import browser_profiles

        row = browser_profiles.resolve(profile) if browser_profiles.enabled() else None
        base = row["path"] if row and row.get("path") else browser_profiles.browser_dir()
    except Exception:  # noqa: BLE001
        base = ""
    return base if base and os.path.isdir(base) else ""


def wait_session(chat: Chat, entry_id: str, timeout: float = 45.0, step: float = 1.5,
                 sleep=time.sleep, clock=time.time) -> str:
    """The session a new chat's first run minted, or "" after `timeout`."""
    end = clock() + timeout
    while clock() < end:
        try:
            sid = chat.session_for(entry_id)
        except RuntimeError:
            sid = ""
        if sid:
            return sid
        sleep(step)
    return ""
