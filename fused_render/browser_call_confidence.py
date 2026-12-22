"""Confidence label for a breakout answer heard on a live call (D1800).

The label comes from evidence the run produced, not only from what the model
says about itself. Capping rules, applied in order, each can only lower it:

1. Start from the model's own "confidence" in its answer-meta trailer. With no
   usable trailer start at "likely" if any reading tool succeeded, else "guess".
2. status timeout, partial or cancelled: at most "research".
3. No successful reading tool result in the run: at most "guess", unless the
   answer rests on the call transcript alone (transcript_only), then at most
   "likely".
4. Only transcript evidence was read (no file, PR, issue, release, page, web or
   chat): at most "likely".
5. "solid" needs at least one primary source read (file, pr, issue, release,
   page, web) AND every key token of the answer (figures, #123, names, quoted
   text, file names) found literally in the captured tool results. Otherwise
   at most "likely".
6. A quick take from the small model with no source read is "likely" when it is
   grounded in the transcript, else "guess" (quick_label).
7. "computed" (D1802): an instant fact the APP worked out itself (its clock,
   arithmetic, a conversion between known zones or units; browser_call_compute)
   is "solid" with that one source. A model can never earn it: a "computed"
   source in its trailer is never read and never primary, so it keeps the
   lower label.

Each source the model lists keeps read=true only when a tool of that kind
really succeeded in this run.
"""

from __future__ import annotations

import json
import re
from typing import Any

LABELS = ("solid", "likely", "research", "guess")  # best to worst
DISPLAY = {
    "solid": "Solid",
    "likely": "Likely",
    "research": "Needs more research",
    "guess": "My guess",
}
SOURCE_KINDS = ("file", "pr", "issue", "release", "web", "chat", "transcript", "page", "computed")
#: The app's own worked-out value (rule 7): no tool of a run can support it.
COMPUTED = "computed"
PRIMARY_KINDS = frozenset({"file", "pr", "issue", "release", "page", "web"})

TRAILER_INSTRUCTIONS = (
    "After the spoken answer and the \"Source:\" line, end with ONE fenced block "
    "exactly like:\n"
    "```answer-meta\n"
    '{"sources":[{"kind":"file|pr|issue|release|web|chat|transcript|page",'
    '"ref":"path, #123, URL","read":true,"date":"YYYY-MM-DD or null"}],'
    '"confidence":"solid|likely|research|guess","why":"<=15 words",'
    '"next_check":"<=8 words or null"}\n'
    "```\n"
    "Set read=true only for things you actually opened or ran in THIS run."
)

MAX_SOURCES = 8
MAX_REF = 200
MAX_WHY = 120
MAX_NEXT = 60
EVIDENCE_CAP = 200 * 1024
_MARKER = "```answer-meta"
_FENCE_RE = re.compile(r"```answer-meta[ \t]*\n(.*?)```", re.S)
_UNTAGGED_RE = re.compile(r"```[ \t]*\n(\{.*?\})[ \t]*\n?```", re.S)
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _rank(lbl: str) -> int:
    return LABELS.index(lbl)


def _cap(lbl: str, worst: str) -> str:
    """Return the worse of the two labels."""
    return lbl if _rank(lbl) >= _rank(worst) else worst


# ---------------------------------------------------------------- trailer


def _validate_meta(obj: Any) -> dict | None:
    if not isinstance(obj, dict):
        return None
    conf = obj.get("confidence")
    if conf not in LABELS:
        return None
    why = obj.get("why", "")
    if why is None:
        why = ""
    if not isinstance(why, str) or len(why) > MAX_WHY:
        return None
    raw_sources = obj.get("sources", [])
    if raw_sources is None:
        raw_sources = []
    if not isinstance(raw_sources, list) or len(raw_sources) > MAX_SOURCES:
        return None
    sources = []
    for s in raw_sources:
        if not isinstance(s, dict) or s.get("kind") not in SOURCE_KINDS:
            return None
        ref = s.get("ref")
        if not isinstance(ref, str) or not ref or len(ref) > MAX_REF:
            return None
        read = s.get("read", False)
        if not isinstance(read, bool):
            return None
        date = s.get("date")
        if not (isinstance(date, str) and _DATE_RE.match(date)):
            date = None
        sources.append({"kind": s["kind"], "ref": ref, "read": read, "date": date})
    nxt = obj.get("next_check")
    if not isinstance(nxt, str) or not nxt or len(nxt) > MAX_NEXT:
        nxt = None
    return {"sources": sources, "confidence": conf, "why": why, "next_check": nxt}


def _partial_marker_len(text: str) -> int:
    """Length of a tail of text that is a proper prefix of the opening marker."""
    for n in range(min(len(_MARKER) - 1, len(text)), 2, -1):
        if _MARKER.startswith(text[-n:]):
            return n
    return 0


def split_trailer(text: str) -> tuple[str, dict | None]:
    """Strip the answer-meta trailer; return (visible_text, parsed_meta or None).

    While streaming, an opened but unclosed trailer, or a half-typed opening
    marker at the very end, is hidden too.
    """
    m = _FENCE_RE.search(text)
    if m:
        meta = None
        try:
            meta = _validate_meta(json.loads(m.group(1)))
        except ValueError:
            pass
        return text[: m.start()].rstrip(), meta
    idx = text.find(_MARKER)
    if idx >= 0:
        return text[:idx].rstrip(), None
    for m in _UNTAGGED_RE.finditer(text):
        try:
            obj = json.loads(m.group(1))
        except ValueError:
            continue
        if isinstance(obj, dict) and "confidence" in obj:
            return text[: m.start()].rstrip(), _validate_meta(obj)
    n = _partial_marker_len(text)
    if n and text[:-n].count("```") % 2 == 0:  # not the closing fence of a code block
        return text[:-n].rstrip(), None
    return text, None


# --------------------------------------------------------------- evidence

READING_TOOLS = frozenset({"Read", "Grep", "Glob", "Bash", "WebFetch", "WebSearch"})


def _is_reading(name: str) -> bool:
    return name in READING_TOOLS or name.startswith("mcp__")


def _kinds_for(name: str, inp: Any) -> set[str]:
    inp = inp if isinstance(inp, dict) else {}
    kinds: set[str] = set()
    if name in ("Read", "Grep", "Glob"):
        kinds.add("file")
        blob = " ".join(str(v) for v in inp.values())
        if "/.claude/projects/" in blob:
            kinds.add("chat")
    elif name == "Bash":
        cmd = str(inp.get("command", ""))
        if "gh pr" in cmd:
            kinds.add("pr")
        elif "gh issue" in cmd:
            kinds.add("issue")
        elif "gh release" in cmd:
            kinds.add("release")
        elif re.search(r"\bgh\b|\bgit\b", cmd):
            kinds.add("git")
        else:
            kinds.add("file")
        if "/.claude/projects/" in cmd:
            kinds.add("chat")
    elif name in ("WebFetch", "WebSearch"):
        kinds.add("web")
    elif name == "mcp__fused_render__browser_transcript":
        kinds.add("transcript")
    elif name.startswith("mcp__fused_render__browser_"):
        kinds.add("page")
    return kinds


def _result_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(
            b.get("text", "")
            for b in content
            if isinstance(b, dict) and isinstance(b.get("text"), str)
        )
    return ""


class Evidence:
    """What the run's tools actually returned, collected from stream-json rows."""

    def __init__(self) -> None:
        self.tool_uses: list[dict] = []
        self.read_any = False
        self.kinds_read: set[str] = set()
        self._by_id: dict[str, dict] = {}
        self._chunks: list[str] = []
        self._size = 0
        self._lower: str | None = None

    def feed(self, row: Any) -> None:
        if not isinstance(row, dict):
            return
        msg = row.get("message")
        content = msg.get("content") if isinstance(msg, dict) else row.get("content")
        if not isinstance(content, list):
            return
        for b in content:
            if not isinstance(b, dict):
                continue
            if b.get("type") == "tool_use":
                use = {"name": str(b.get("name", "")), "input": b.get("input") or {}}
                self.tool_uses.append(use)
                if b.get("id"):
                    self._by_id[b["id"]] = use
            elif b.get("type") == "tool_result":
                self._result(b)

    def _result(self, b: dict) -> None:
        if b.get("is_error"):
            return
        use = self._by_id.get(b.get("tool_use_id", ""))
        if not use or not _is_reading(use["name"]):
            return
        self.read_any = True
        self.kinds_read |= _kinds_for(use["name"], use["input"])
        text = _result_text(b.get("content"))
        room = EVIDENCE_CAP - self._size
        if room > 0 and text:
            text = text[:room]
            self._chunks.append(text)
            self._size += len(text)
            self._lower = None

    def contains(self, s: str) -> bool:
        if not s:
            return False
        if self._lower is None:
            self._lower = "\n".join(self._chunks).lower()
        return s.lower() in self._lower


# ------------------------------------------------------------- key tokens

_EXT = "py|ts|tsx|js|jsx|json|md|html|css|toml|yaml|yml|sh|rs|go|txt|sql"
_TOKEN_RE = re.compile(
    r'(?P<quoted>"[^"\n]{2,60}"|`[^`\n]{2,60}`)'
    rf"|(?P<file>(?:[\w.-]+/)*[\w-]+\.(?:{_EXT})\b)"
    r"|(?P<date>\b\d{4}-\d{2}-\d{2}\b)"
    r"|(?P<ref>#\d+\b)"
    r"|(?P<num>\b\d{1,3}(?:,\d{3})+(?:\.\d+)?%?|\b\d+\.\d+%?|\b\d{2,}%?|\b\d+%)"
    r"|(?P<name>\b[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+\b)"
)


def key_tokens(answer: str) -> list[str]:
    """Things in the answer that should literally appear in the evidence."""
    body = re.split(r"\n\s*Source:", answer, maxsplit=1)[0]
    out: list[str] = []
    for m in _TOKEN_RE.finditer(body):
        tok = m.group(0)
        if m.lastgroup == "quoted":
            tok = tok[1:-1].strip()
        if tok and tok not in out:
            out.append(tok)
        if len(out) >= 8:
            break
    return out


def _token_in(tok: str, ev: Evidence) -> bool:
    if ev.contains(tok):
        return True
    if tok.startswith("#") and tok[1:].isdigit():
        n = tok[1:]
        return ev.contains(f"pull/{n}") or ev.contains(f"issues/{n}")
    if "," in tok:
        return ev.contains(tok.replace(",", ""))
    return False


# ------------------------------------------------------------------ label

_BAD_STATUS = {
    "timeout": "Ran out of time",
    "partial": "Answer was cut short",
    "cancelled": "Run was cancelled",
}
_SUPPORT = {
    "file": {"file", "git"},
    "pr": {"pr"},
    "issue": {"issue"},
    "release": {"release"},
    "web": {"web"},
    "chat": {"chat"},
    "transcript": {"transcript"},
    "page": {"page"},
}


def quick_label(grounded_in_transcript: bool, computed_by_app: bool = False) -> str:
    """Label for a quick take that read no source: "solid" only for a value
    the app computed itself (rule 7), else the small model's (rule 6)."""
    if computed_by_app:
        return "solid"
    return "likely" if grounded_in_transcript else "guess"


def computed_source(ref: str) -> dict:
    """The one source of an app-computed value ("This Mac's clock", …)."""
    return {"kind": COMPUTED, "ref": ref, "read": True, "date": None}


def label(
    meta: dict | None,
    evidence: Evidence,
    *,
    status: str,
    transcript_only: bool = False,
    answer: str,
) -> dict:
    sources = []
    for s in (meta or {}).get("sources", []):
        ok = bool(s["read"]) and bool(_SUPPORT.get(s["kind"], set()) & evidence.kinds_read)
        sources.append({**s, "read": ok})

    lbl = (meta or {}).get("confidence") or ("likely" if evidence.read_any else "guess")
    reason = ""

    def lower(to: str, why: str) -> None:
        nonlocal lbl, reason
        new = _cap(lbl, to)
        if new != lbl or not reason:
            if new != lbl:
                reason = why
        lbl = new

    if status in _BAD_STATUS:
        lower("research", _BAD_STATUS[status])
    if not evidence.read_any:
        if transcript_only:
            lower("likely", "Only the call itself")
        else:
            lower("guess", "No source read")
    elif evidence.kinds_read <= {"transcript"}:
        lower("likely", "Only the call itself")

    if lbl == "solid":
        primary = [s for s in sources if s["kind"] in PRIMARY_KINDS and s["read"]]
        if meta is None:
            primary = evidence.kinds_read & PRIMARY_KINDS
        missing = [t for t in key_tokens(answer) if not _token_in(t, evidence)]
        if not primary:
            lower("likely", "No primary source read")
        elif missing:
            lower("likely", f"{missing[0]} not found in sources")
        else:
            ref = primary[0]["ref"] if meta is not None else ""
            reason = f"Read {ref}; figures match" if ref else "Read the source; figures match"

    if not reason:
        reason = (meta or {}).get("why") or {
            "solid": "Read the source",
            "likely": "Source read, not fully checked",
            "research": "Needs a closer look",
            "guess": "No source read",
        }[lbl]
    return {"label": lbl, "why": reason, "sources": sources}


# ----------------------------------------------------------------- prefix

_PREFIXES = {"guess": "Guess: ", "research": "Not sure: "}


def spoken_prefix(lbl: str) -> str:
    return _PREFIXES.get(lbl, "")


def with_prefix(text: str, lbl: str) -> str:
    """Prepend the spoken prefix once, so reading aloud is safe."""
    prefix = spoken_prefix(lbl)
    if not prefix:
        return text
    head = text.lstrip().lower()
    if head.startswith("guess:") or head.startswith("not sure:"):
        return text
    return prefix + text
