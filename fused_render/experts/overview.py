"""An expert's Overview tab (docs/experts.md §11): what it did for the user and what it knows, put together from its
home on each read. Nothing here writes.

    card      `overview.json` at the home's root, written by the learning run in the expert's own voice
              (update.PROMPT): `{line, sub, stat: {value, label} | null, ask: [question]}`. Model-written, so read
              shape-checked and clipped; None when absent or unusable (the page falls back to the name and `about`)
    helped    the conversations that brought it in, by kind, from the first line of each `inbox/` and
              `inbox-archive/` file (`notes.parse`), one per session (the file name carries 8 characters of its id).
              It counts conversations, not calls: a task that pulled it five times is one. `recent` is the 3 newest,
              with the full session id from the state (`sources`, the main chat and the folded ones) so a task row
              opens in Tasks
    facts     memory.md's lines; `skills` its skill folders; with no questions on the card, `topics` from the skills
    learned   the newest learning run that changed memory or skills: the first paragraph of its reply (git, so the
              page reads this route when the row's learning state moves, never on its 10 s tick)
    session   the main chat's session id, for seeding its composer from a question
"""
from __future__ import annotations

import os
import re
import time

from fused_render.experts import chat, history, notes
from fused_render.experts import home as hm

CARD = "overview.json"
LINE_MAX, SUB_MAX, VALUE_MAX, LABEL_MAX, ASK_MAX, ASK_N = 80, 140, 14, 28, 80, 3
RECENT_N = 3
TOPIC_MAX = 48
LEARNED_MAX = 400
#: An inbox file's name: `<YYYYMMDD-HHMMSS>-<8 chars of the session id>-<6 hex>.md` (notes.add, update.point).
_NAME = re.compile(r"^(\d{8}-\d{6})-([A-Za-z0-9]{1,8})-[0-9A-Za-z]+\.md$")
#: A main-chat message an app page sent (`appdoor`): its chat title starts so.
_APP = re.compile(r'^\[Message from the app "([^"]{1,80})"')
_FACT = re.compile(r"^\s*[-*] \S", re.M)


def _clip(v, n: int) -> str:
    if not isinstance(v, str):
        return ""
    s = " ".join(v.split())
    return s if len(s) <= n else s[: n - 1].rstrip() + "…"


def card(home: str) -> dict | None:
    d = hm.read_json(os.path.join(home, CARD), None)
    if not isinstance(d, dict):
        return None
    line = _clip(d.get("line"), LINE_MAX)
    if not line:
        return None
    stat = d.get("stat") if isinstance(d.get("stat"), dict) else {}
    value, label = _clip(stat.get("value"), VALUE_MAX), _clip(stat.get("label"), LABEL_MAX)
    asks = d.get("ask") if isinstance(d.get("ask"), list) else []
    return {"line": line, "sub": _clip(d.get("sub"), SUB_MAX),
            "stat": {"value": value, "label": label} if value and label else None,
            "ask": [a for a in (_clip(x, ASK_MAX) for x in asks) if a][:ASK_N]}


def _first_line(path: str) -> str:
    try:
        with open(path, encoding="utf-8", errors="replace") as fh:
            return fh.readline()
    except OSError:
        return ""


def _conversations(home: str) -> dict[str, dict]:
    """`{sid8: {kind, title, at}}`: the newest entry of each session among the waiting and the learned ones."""
    out: dict[str, dict] = {}
    for folder in ("inbox", "inbox-archive"):
        try:
            names = os.listdir(os.path.join(home, folder))
        except OSError:
            continue
        for name in names:
            m = _NAME.match(name)
            if not m:
                continue
            try:
                at = time.mktime(time.strptime(m.group(1), "%Y%m%d-%H%M%S"))
            except ValueError:
                continue
            p = notes.parse(_first_line(os.path.join(home, folder, name)))
            kind, title = p["kind"], p["title"]
            if kind == "note":  # a task's note: that task helped by it
                kind = "task"
            app = _APP.match(title)
            if app:
                kind, title = "app", app.group(1)
            prev = out.get(m.group(2))
            if prev is None or at > prev["at"]:
                out[m.group(2)] = {"kind": kind, "title": title, "at": at}
    return out


def _sessions(home: str) -> list[str]:
    st = chat.load(home)
    return [*st["sources"], *([st["main"]] if st["main"] else []), *(f["session_id"] for f in st["folded"])]


def _topics(skills: list[dict]) -> list[str]:
    """What to ask about when the card names no questions: each skill's description up to its first sentence
    when that is short, else its folder name in words."""
    out = []
    for s in skills:
        first = re.split(r"(?<=[.!?])\s|\bUse when\b", s.get("description") or "", maxsplit=1)[0].strip().rstrip(".")
        if not first or len(first) > TOPIC_MAX:
            first = s["name"].replace("-", " ").replace("_", " ").strip().capitalize()
        if first:
            out.append(_clip(first, TOPIC_MAX))
    return out[:ASK_N]


def _plain(text: str) -> str:
    """A reply's first paragraph as plain text: Markdown emphasis, code ticks and a list bullet dropped."""
    para = next((p for p in re.split(r"\n\s*\n", text.strip()) if p.strip()), "")
    para = re.sub(r"^\s*(?:[-*]|\d+\.)\s+", "", para, flags=re.M)
    para = re.sub(r"\*\*|__|`|^#+\s*", "", para, flags=re.M)
    return _clip(para, LEARNED_MAX)


def learned(home: str) -> dict | None:
    for c in history.changes(home):
        if c["label"] == "Update" and c["changed"]:
            text = _plain(history.learned(home, c["sha"]).get("reply") or "")
            return {"sha": c["sha"], "at": c["at"], "text": text} if text else None
    return None


def read(spec) -> dict:
    home = spec.home
    convs = _conversations(home)
    full = _sessions(home)
    helped = {"task": 0, "breakout": 0, "chat": 0, "app": 0}
    for c in convs.values():
        helped[c["kind"]] = helped.get(c["kind"], 0) + 1
    recent = [{**c, "session_id": next((s for s in full if s.startswith(sid8)), "")}
              for sid8, c in sorted(convs.items(), key=lambda kv: -kv[1]["at"])[:RECENT_N]]
    skills = hm.skills(home)
    own = card(home)
    return {
        "card": own,
        "helped": helped,
        "recent": recent,
        "facts": len(_FACT.findall(hm.read_text(os.path.join(home, "memory.md")))),
        "skills": len(skills),
        # Questions the card wrote, else topics from the skills (the page asks "Tell me about …" for those).
        "ask": own["ask"] if own and own["ask"] else [],
        "topics": [] if own and own["ask"] else _topics(skills),
        "learned": learned(home),
        "session_id": chat.load(home)["main"] or "",
    }
