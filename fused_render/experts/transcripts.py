"""Reading a conversation for a place's learning run (place_learn.py): a short plain-text excerpt of a Claude Code
transcript.

That run never opens a transcript. The app writes the excerpt into the run's own folder: what the user
said in full, what Claude said clipped, each tool call as one line, and a tool's answer only when it failed. That
keeps a run cheap (a transcript's lines run to tens of thousands of tokens), keeps it inside its folder, and
keeps raw tool output (web pages, file contents, other programs' text) out of what it learns from.
"""
from __future__ import annotations

import json

USER_CAP = 2000
SAID_CAP = 700
TOOL_CAP = 160
ERROR_CAP = 300
#: One conversation's excerpt: when it is longer, the start and the end are kept (how it began, how it ended).
#: How much of a conversation's first message is kept to tell whose words it is (place_learn `_mine`).
FIRST_CAP = 240
EXCERPT_CAP = 36_000
HEAD_KEEP = 8_000


def path(target: str, session_id: str) -> str:
    from fused_render.experts import chat

    return chat.transcript(target, session_id)


def line_count(p: str) -> int:
    try:
        with open(p, "rb") as fh:
            return sum(1 for _ in fh)
    except OSError:
        return 0


def shared_prefix(p: str, other: str) -> int:
    """How many leading lines of the transcript at `p` are the conversation at `other` over again: a fork
    starts as a copy of its parent (the same messages, by `uuid`), and those lines were learned from already."""
    def ids(path):
        out = []
        try:
            with open(path, encoding="utf-8", errors="replace") as f:
                for ln in f:
                    try:
                        row = json.loads(ln)
                    except ValueError:
                        row = None
                    out.append(str(row.get("uuid") or "") if isinstance(row, dict) else "")
        except OSError:
            pass
        return out
    a, b = ids(p), ids(other)
    n = 0
    while n < len(a) and n < len(b) and a[n] and a[n] == b[n]:
        n += 1
    return n


def grew(p: str, line: int) -> bool:
    """Something was SAID in the transcript at `p` after line `line`. A longer file is not enough: Claude Code
    appends bookkeeping rows (a summary, the last prompt) to a conversation nobody continued."""
    return line_count(p) > line and bool(read(p, line)["lines"])


def _clip(text, cap: int) -> str:
    s = " ".join(str(text or "").split())
    return s if len(s) <= cap else s[: cap - 1].rstrip() + "…"


def _strip(text: str) -> str:
    """A user message without the blocks the app puts before what was typed."""
    try:
        from fused_render.claude_agent import agent_module

        return agent_module()._strip_machinery(text)
    except Exception:  # noqa: BLE001
        return text


def _tool_line(block: dict) -> str:
    name = str(block.get("name") or "tool")
    inp = block.get("input") if isinstance(block.get("input"), dict) else {}
    for key in ("file_path", "path", "command", "skill", "pattern", "url", "title", "prompt", "description"):
        if inp.get(key):
            return f"{name}: {_clip(inp[key], TOOL_CAP)}"
    return name + (": " + _clip(json.dumps(inp, ensure_ascii=False), TOOL_CAP) if inp else "")


def _result_text(content) -> str:
    if isinstance(content, str):
        return content
    return " ".join(str(b.get("text") or "") for b in content or () if isinstance(b, dict))


def handled(p: str) -> str:
    """Every string the session at `p` passed to a tool or got back from one, as one lower-case text with single
    spaces: what the conversation itself read or wrote, as opposed to what it only had in its instructions.
    (`history.keep_unread` asks it whether a memory line the session dropped was one it ever named.)"""
    out: list[str] = []

    def walk(v) -> None:
        if isinstance(v, str):
            out.append(v)
        elif isinstance(v, dict):
            for x in v.values():
                walk(x)
        elif isinstance(v, (list, tuple)):
            for x in v:
                walk(x)

    try:
        with open(p, encoding="utf-8", errors="replace") as f:
            for ln in f:
                try:
                    row = json.loads(ln)
                except ValueError:
                    continue
                if not isinstance(row, dict) or row.get("type") not in ("user", "assistant"):
                    continue
                content = (row.get("message") or {}).get("content")
                for b in content if isinstance(content, list) else ():
                    if isinstance(b, dict) and b.get("type") == "tool_use":
                        walk(b.get("input"))
                    elif isinstance(b, dict) and b.get("type") == "tool_result":
                        walk(b.get("content"))
    except OSError:
        return ""
    return " ".join(" ".join(out).lower().split())


def read(p: str, start: int = 0) -> dict:
    """`{lines, total, title, skills, users, errors}` for the transcript at `p` from line `start` on. `lines` is the
    excerpt; `total` the file's line count; `title` the first words of the first thing the user typed (of the whole
    conversation); `skills` the skills the session invoked; `users` and `errors` count the user's messages and the
    failed tool calls in the part read."""
    try:
        with open(p, encoding="utf-8", errors="replace") as f:
            rows = f.readlines()
    except OSError:
        return {"lines": [], "total": start, "title": "", "skills": [], "users": 0, "errors": 0, "first": ""}
    out, skills, title, users, errors, first = [], [], "", 0, 0, ""
    for i, ln in enumerate(rows):
        try:
            row = json.loads(ln)
        except ValueError:
            continue
        if not isinstance(row, dict) or row.get("type") not in ("user", "assistant") \
                or row.get("isMeta") or row.get("isSidechain"):
            continue
        content = (row.get("message") or {}).get("content")
        blocks = [{"type": "text", "text": content}] if isinstance(content, str) else \
            [b for b in content or () if isinstance(b, dict)]
        for b in blocks:
            kind = b.get("type")
            if kind == "text":
                text = str(b.get("text") or "").strip()
                if row["type"] == "user":
                    text = _strip(text).strip()
                    if text and not title:
                        title = _clip(text, 60)
                        first = _clip(text, FIRST_CAP)
                if not text or i < start:
                    continue
                if row["type"] == "user":
                    users += 1
                    out.append("USER: " + _clip(text, USER_CAP))
                else:
                    out.append("CLAUDE: " + _clip(text, SAID_CAP))
            elif kind == "tool_use":
                if b.get("name") == "Skill":
                    s = str((b.get("input") or {}).get("skill") or "")
                    if s and s not in skills:
                        skills.append(s)
                if i >= start:
                    out.append("  TOOL " + _tool_line(b))
            elif kind == "tool_result" and b.get("is_error") and i >= start:
                errors += 1
                out.append("  FAILED: " + _clip(_result_text(b.get("content")), ERROR_CAP))
    return {"lines": out, "total": len(rows), "title": title, "skills": skills, "users": users, "errors": errors,
            "first": first}


def excerpt(got: dict, head: str) -> str:
    """The excerpt file's text: `head` (which conversation this is), then the lines, the middle left out when long."""
    body = "\n".join(got["lines"])
    if len(body) > EXCERPT_CAP:
        tail = body[-(EXCERPT_CAP - HEAD_KEEP):]
        body = (body[:HEAD_KEEP].rsplit("\n", 1)[0] + "\n\n[… the middle of this conversation is left out …]\n\n"
                + tail[tail.find("\n") + 1:])
    return head.rstrip() + "\n\n" + (body or "(nothing was said in this part)") + "\n"
