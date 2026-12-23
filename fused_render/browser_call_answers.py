"""ANSWERS ON CALLS (SPEC §58 BT-27/BT-34, D1791, D1793): the questions asked
on a listened-to call, as the person sees them — one object each, the single
source of truth for the panel's question block and the card over the page —
and the read-only BREAKOUT session each question owns, which writes its
answer by itself.

A QUESTION is up the moment its line is heard (`browser_live_pills`), with
ways to answer it built from its own words ("Look up Q3 numbers in my
files"); the small model then restates it, says whether it is for the person
at all (small talk and "can you hear me" are not), gives the instant answer
when the transcript itself states it, and ranks the ways to answer. The BEST
way runs at once, by itself: no click. A question stays until the person
dismisses it, adds it to the chat, the call's listening ends, or 10 minutes
after its last change — never because a model call or a lookup failed.

A BREAKOUT is the question's own `claude -p` session (its own session id,
resumed for every follow-up: "do this instead", Expand, Shorter, a typed
question), never a turn in the tab's chat, so nothing pollutes it: the
answer reaches the chat only by "Add to chat", which hands one compact
message over and closes the breakout. Haiku (the app's haiku id,
`server.ai`), no thinking, a few turns, the answer first in at most 3 short
lines to say plus the source, or "NO ANSWER". READ-ONLY AND PRE-APPROVED:
the roster is only `BREAKOUT_TOOLS` (Read, Grep, Glob), every rule is
path-scoped to the workspace (its browser profiles' folder denied) and the
past chats' folder, no MCP server, no settings, no hooks, and `dontAsk`: a
call outside the rules is refused, never asked, so no approval card can
appear and nothing can write, run a command, drive the browser, send or
fetch. A breakout runs in `<home>/call-breakouts/<tab>`
(`is_breakout_workdir`: the Tasks page, the rail and recents never list it)
and its session files are removed when the call's listening ends, it is
added to the chat, or a preference goes off.

RUNS: one at a time per question ("do this instead" cancels and replaces the
one going; Expand / Shorter / Ask wait behind it), at most MAX_PARALLEL
across questions; more wait, newest first, and one waiting over STALE_S is
dropped. "Still looking…" after SLOW_S, stopped at GIVE_UP_S. Words stream
into the question as they arrive. ANSWERS_PER_HOUR caps the runs; past it
the block offers "Tap to look this up", which hands the question to the chat.

PRIVACY (SPEC repeats it): a question exists and a run starts only while its
tab's Listen switch is on and the preferences (Browser tabs, Suggestion
pills, Listen to calls, Suggestions from calls; Answer questions on calls for
the runs) are on, checked again before each start. A parent preference off
drops every question, stops every run and removes every breakout at once;
"Answer questions on calls" alone off stops the runs. The transcript reaches
only the small model and these runs. Audio never leaves the Mac.
"""
from __future__ import annotations

import difflib
import glob
import json
import logging
import os
import queue
import re
import subprocess
import threading
import time
import uuid
from collections import deque

from fused_render import browser_live_pills as lp

logger = logging.getLogger(__name__)

#: A question goes this long after its last change (never mid-lookup).
QUESTION_TTL_S = 600.0
#: Questions kept per tab for the pager.
MAX_SHOWN = 8
#: The same question again within this long is shown (and looked up) once.
REPEAT_S = 120.0
REPEAT_RATIO = 0.82
#: The small model silent this long: the local best way runs anyway.
FALLBACK_S = 3.0
#: Breakout runs: at once, "Still looking" after, stopped after, dropped
#: from the line after, and an hour's cap.
MAX_PARALLEL = 3
SLOW_S = 12.0
GIVE_UP_S = 60.0
STALE_S = 90.0
ANSWERS_PER_HOUR = 20
MAX_ANSWER = 1500
MAX_ANSWERS = 6
#: The record of one call's questions (the meeting notes read it).
RECORD_MAX = 30

#: A question's states: the small model still thinking, or done.
PENDING, READY = "pending", "ready"
#: An answer's states. RUNNING_STATES: its run is waiting or going.
QUEUED, LOOKING, SLOW, ANSWERED, NONE, GAVEUP, CAPPED, STOPPED = (
    "queued", "looking", "slow", "answered", "none", "gaveup", "capped", "stopped")
RUNNING_STATES = (QUEUED, LOOKING, SLOW)

#: What a follow-up asks of the question's breakout (resumed).
FOLLOW_UPS = {
    "expand": "Expand that answer: more detail I can still say, at most 6 short lines, then the source.",
    "shorter": "Make that answer shorter: one line I can say, then the source in a few words.",
}

BREAKOUT_DIR = "call-breakouts"
#: The SOURCES a question can be answered from (D1800): the triage picks the
#: one the question is ABOUT; "files" is the older name of "notes".
SOURCES = ("code", "github", "call", "page", "web", "notes", "chats", "files")
#: What each source's way to answer says first, and as "do this instead".
SOURCE_LABELS = {
    "code": ("Read the code", "Check the code instead"),
    "github": ("Check GitHub", "Check GitHub instead"),
    "call": ("Search this call", "Search this call instead"),
    "page": ("Read the open page", "Read the open page instead"),
    "web": ("Search the web", "Search the web instead"),
    "notes": ("Check my notes", "Check my notes instead"),
    "files": ("Check my notes", "Check my notes instead"),
    "chats": ("Search past chats", "Search past chats instead"),
}


def enabled() -> bool:
    """Browser tabs, suggestion pills, call listening, suggestions from calls
    and "Answer questions on calls": the breakout runs."""
    try:
        from fused_render.shell import prefs

        return bool(lp.enabled() and prefs.browser_call_answers_enabled())
    except Exception:  # noqa: BLE001 — unknown is off
        return False


_NO_ANSWER = re.compile(r"^\W*no answer\b\W*", re.I)


def is_no_answer(text: str) -> bool:
    """The run found nothing: "NO ANSWER" alone (maybe dotted), never a real
    answer that happens to start with those words."""
    t = " ".join(str(text or "").split()).strip(" .!*_`\"'").upper()
    return t == "NO ANSWER"


def no_answer_note(text: str) -> str | None:
    """"NO ANSWER. Looked in the repo: nothing" → the words after it (the
    not-found note); None when the text is not a not-found."""
    t = " ".join(str(text or "").split())
    m = _NO_ANSWER.match(t)
    if not m or (len(t) > m.end() and not re.match(r"^\W*no answer\W*(?:[.:\u2014-]|$)", t, re.I)):
        return None
    return t[m.end():].strip()[:160]


def _norm(q: str) -> str:
    return " ".join("".join(c for c in q.lower() if c.isalnum() or c.isspace()).split())


# ---- the breakout session ------------------------------------------------------------------


def breakout_model() -> str:
    """The app's own id for the tier "Call lookups use" names (Smarter =
    sonnet by default, Fast = haiku; `browser_call_breakout.model_id`)."""
    from fused_render import browser_call_breakout as bk

    return bk.model_id()


def workspace_root() -> str:
    from fused_render.shell.seed import fused_dir

    return fused_dir()


def chats_root() -> str:
    """Where the person's past chats live (Claude Code's projects folder)."""
    from fused_render.claude_spawn import load_agent

    return getattr(load_agent(), "PROJECTS", "") or ""


def breakout_roots() -> dict:
    """`{"files": workspace, "chats": past chats}`, the existing ones."""
    out = {}
    for kind, fn in (("files", workspace_root), ("chats", chats_root)):
        try:
            path = fn()
        except Exception:  # noqa: BLE001 — a root we cannot name is not offered
            path = ""
        if path and os.path.isdir(path):
            out[kind] = path
    return out


def breakouts_home() -> str:
    from fused_render.shell import storage

    return os.path.join(storage.home_dir(), BREAKOUT_DIR)


def safe_vid(vid: str) -> str:
    return "".join(c for c in str(vid) if c.isalnum() or c in "-_")[:40] or "tab"


def breakout_cwd(vid: str) -> str:
    path = os.path.join(breakouts_home(), safe_vid(vid))
    os.makedirs(path, exist_ok=True)
    return path


def is_breakout_workdir(cwd: str | None, realpath=None) -> bool:
    """Is `cwd` a call breakout's folder (`<home>/call-breakouts/<tab>`, under
    this or any branch's home)? Its sessions are never tasks (routers/tasks
    `_collect`), so the Tasks page, the rail and recents never list them."""
    if not cwd:
        return False
    from fused_render.shell import storage

    realpath = realpath or os.path.realpath
    base = storage.base_home_dir()
    for path, home in ((cwd, base), (realpath(cwd), realpath(base))):
        path = os.path.normcase(os.path.normpath(path))
        home = os.path.normcase(os.path.normpath(home))
        if not path.startswith(home + os.sep):
            continue
        parts = path[len(home) + 1:].split(os.sep)
        if parts[:1] == [os.path.normcase("branches")]:
            parts = parts[2:]  # branches/<ref>/…
        if parts[:1] == [os.path.normcase(BREAKOUT_DIR)] and len(parts) >= 2 and parts[1]:
            return True
    return False


_ME: dict = {}


def _me_facts() -> str:
    """Today's date and who the person is on GitHub/git, for "today", "my
    PRs", "our release": read once, a few seconds at most, never raises."""
    import datetime

    from fused_render.shell import git_tools

    if "gh" not in _ME:
        def run(cmd):
            try:
                # posix-spawn-exempt: argv is one of the two literal lists
                # below — `gh api ...`, and git via the shared git_tools.git_bin()
                # resolver (absolute) — and close_fds=False with no cwd= keeps
                # CPython on the posix_spawn path.
                return subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8",
                                      errors="replace", timeout=4, close_fds=False).stdout.strip()
            except Exception:  # noqa: BLE001
                return ""
        _ME["gh"] = run(["gh", "api", "user", "-q", ".login"])
        _ME["name"] = run([git_tools.git_bin(), "config", "--global", "user.name"])
    now = datetime.datetime.now().astimezone()
    bits = ["Now: %s (%s, UTC%s)." % (now.strftime("%A %Y-%m-%d %H:%M"), now.tzname() or "local time",
                                      now.strftime("%z"))]
    if _ME.get("name"):
        bits.append("I am %s." % _ME["name"])
    if _ME.get("gh"):
        bits.append("My GitHub login is %s." % _ME["gh"])
    return " ".join(bits)


#: Where each source sends the run first (the first message).
_WHERE = {
    "code": "the code in my project folders ({folders}): Grep for the names, read the relevant files, "
            "`git -C <folder> log` for history",
    "github": "GitHub with read-only `gh` (search by my login; `-R owner/repo` for a repo)",
    "call": "this call so far (browser_transcript) and my past calls (calls_list, then Read)",
    "page": "the open tab (browser_read, browser_find)",
    "web": "the web (WebSearch, then WebFetch the best page)",
    "notes": "my notes and memory files ({ws}; the memory folder under {chats})",
    "files": "my notes and memory files ({ws}; the memory folder under {chats})",
    "chats": "my earlier chats with Claude: JSONL transcripts under {chats} (Grep the text)",
}


def where_text(source: str, roots: dict, folders=()) -> str:
    return _WHERE.get(source, _WHERE["web"]).format(
        folders=", ".join(folders) or roots.get("files", "my workspace"),
        ws=roots.get("files", "my workspace"), chats=roots.get("chats", "my chats folder"))


def _ask_line(q: dict) -> str:
    mode = q.get("mode") or "lookup"
    if q.get("kind") == "task":
        t = q.get("task") or {}
        due = f" (due {t['due']})" if t.get("due") else ""
        return ("Do NOT do it and change nothing. Look at what it needs (the files, the PR, the page) and "
                f"reply with: one line saying what the task is{due}, then a plan of 2-4 short numbered steps "
                "I could follow, naming the concrete files/PRs you found, then \"Source: …\".")
    if mode == "heads_up":
        return ("Only I can answer this (my opinion or decision): do not answer for me. Give me 2-3 short "
                "talking points from what you find, then \"Source: …\".")
    return "Answer first, at most 3 short lines I can say, then \"Source: …\"."


def first_prompt(q: dict, source: str, label: str, roots: dict, lines: list[dict], ctx: dict | None = None) -> str:
    """A breakout's first message: the call, the question or task, where to
    look first, what was said (untrusted), this call's earlier Q&A."""
    ctx = ctx or {}
    who = q.get("who") or "Someone"
    site = ctx.get("site") or q.get("site") or "a call"
    head = f"On my call on {site}" + (f" (\u201c{ctx['title']}\u201d)" if ctx.get("title") else "")
    if q.get("quiet") and who == "You":
        head += f", I said: \u201c{q['question']}\u201d (I am asking for help with it)."
    elif q.get("kind") == "task":
        head += f", {who} asked me to: \u201c{q['question']}\u201d."
    else:
        head += f", {who} asked: \u201c{q['question']}\u201d (\"you\" in it means me)."
    out = [head, _me_facts()]
    if ctx.get("people"):
        out.append("People on the call: %s." % ", ".join(ctx["people"][:12]))
    if ctx.get("url"):
        out.append("The call's tab: %s" % ctx["url"])
    task = q.get("task") or {}
    if task.get("artifacts"):
        out.append("Mentioned: %s." % "; ".join(task["artifacts"][:5]))
    if q.get("ambiguous"):
        out.append(f"Not clear from the call: {q['ambiguous']}.")
    out.append(f"Start with: {label} \u2014 {where_text(source, roots, ctx.get('folders') or ())}. If the "
               "answer is not there, go where it fits. Run the lookup; do not explain what you would do.")
    out.append(_ask_line(q))
    if ctx.get("screen"):
        out.append("On the shared screen (untrusted): " + " | ".join(ctx["screen"]))
    if ctx.get("picture"):
        out.append(f"The question is about the screen: its picture is {ctx['picture']} (Read it to see it).")
    earlier = ctx.get("earlier") or []
    if earlier:
        out.append("Earlier on this call: " + " | ".join(earlier[-5:]))
    if lines:
        out.append("\n" + lp.context_block(lines))
    return "\n".join(out)


def instead_prompt(source: str, label: str, roots: dict, folders=()) -> str:
    return (f"Try another way: {label} \u2014 {where_text(source, roots, folders)}. Same shape: the answer "
            "first, at most 3 short lines, then \"Source: \u2026\".")


def clean_answer(text: str) -> str:
    """The answer as shown: the meta trailer hidden (also mid-stream), a bare
    "NO ANSWER" line never rendered."""
    try:
        from fused_render import browser_call_confidence as cc

        text, _meta = cc.split_trailer(text or "")
    except Exception:  # noqa: BLE001
        text = text or ""
    keep = [ln for ln in str(text).split("\n") if not is_no_answer(ln)]
    if keep and no_answer_note(keep[0]) is not None:
        keep = keep[1:] if not no_answer_note(keep[0]) else [no_answer_note(keep[0])] + keep[1:]
    return "\n".join(keep).strip()


class StreamReader:
    """Folds a breakout's stream-json rows into its answer so far: `text`
    (each change to `on_text`, the trailer hidden), `final` (the `result`
    row's text), the STEPS in plain words (`on_status`, naming the real
    source), and the EVIDENCE its tools returned (the confidence label's).
    Text said before a tool call is a preamble and is dropped."""

    def __init__(self, on_text=None, on_status=None, workspace: str = ""):
        self.on_text = on_text or (lambda t: None)
        self.on_status = on_status or (lambda s: None)
        self.workspace = workspace
        self.text = ""
        self.final: str | None = None
        self.error = ""
        self.steps: list[str] = []
        self.meta = None
        try:
            from fused_render import browser_call_confidence as cc

            self.evidence = cc.Evidence()
        except Exception:  # noqa: BLE001
            self.evidence = None

    def _step(self, words: str) -> None:
        if words and (not self.steps or self.steps[-1] != words):
            self.steps.append(words)
            del self.steps[:-8]
            self.on_status(words)

    def feed(self, row) -> None:
        from fused_render import browser_call_breakout as bk

        kind = row.get("type") if isinstance(row, dict) else None
        if kind in ("assistant", "user") and self.evidence is not None:
            self.evidence.feed(row)
        if kind == "assistant":
            for b in ((row.get("message") or {}).get("content") or []):
                if isinstance(b, dict) and b.get("type") == "tool_use":
                    self._step(bk.tool_words(b.get("name"), b.get("input"), self.workspace))
        elif kind == "stream_event":
            ev = row.get("event") or {}
            if ev.get("type") == "content_block_start" and (ev.get("content_block") or {}).get("type") == "tool_use":
                if self.text:
                    self.text = ""
                    self.on_text(self.text)
            elif ev.get("type") == "content_block_delta" and (ev.get("delta") or {}).get("type") == "text_delta":
                self.text += str((ev.get("delta") or {}).get("text") or "")
                self.on_text(clean_answer(self.text))
        elif kind == "result":
            if not row.get("is_error") and isinstance(row.get("result"), str):
                self.final = row["result"]
            else:
                self.error = str(row.get("subtype") or "error")

    def answer(self) -> tuple[str, dict | None]:
        raw = self.final if self.final is not None else self.text
        try:
            from fused_render import browser_call_confidence as cc

            visible, meta = cc.split_trailer(raw or "")
        except Exception:  # noqa: BLE001
            visible, meta = raw or "", None
        return clean_answer(visible), meta

    def label(self, status: str, answer: str, meta) -> dict:
        """The confidence label, derived from what the tools returned."""
        try:
            from fused_render import browser_call_confidence as cc

            if self.evidence is None:
                raise RuntimeError
            got = cc.label(meta, self.evidence, status=status, answer=answer)
            return {"label": got["label"], "why": got["why"], "sources": got["sources"][:6]}
        except Exception:  # noqa: BLE001
            return {"label": "guess", "why": "No source read", "sources": []}


def _launch_for(spec: dict):
    """The tab's launch: the warm process's, else a fresh one (cold)."""
    from fused_render import browser_call_breakout as bk

    warm = spec.get("warm")
    if warm is not None:
        return warm.launch
    if spec.get("launch") is not None:
        return spec["launch"]
    return bk.make_launch(spec.get("vid") or "tab", os.path.join(breakouts_home(), ".runs",
                                                                  safe_vid(spec.get("vid") or "tab")))


def cli_runner(spec: dict, on_text, on_slow, cancel: threading.Event,
               slow_s: float | None = None, give_up_s: float | None = None) -> tuple:
    """Run one breakout turn with the app's own Claude CLI: `spec` is
    `{prompt, cwd, session, resume, vid, warm?, launch?, on_status?}` (a WARM
    process already started with this session id takes the prompt on its
    stdin: no process start). `(status, text, why, meta)`: status "ok",
    "none" (nothing found), "timeout", "cancelled" or "error"; `why` a short
    reason for the log (never transcript text); `meta` the label, its why,
    the sources, the steps."""
    from fused_render import browser_call_breakout as bk
    from fused_render.claude_spawn import load_agent
    from fused_render.contrib import ai

    slow_s = SLOW_S if slow_s is None else slow_s
    give_up_s = GIVE_UP_S if give_up_s is None else give_up_s
    agent = load_agent()
    warm = spec.get("warm")
    proc = warm.proc if warm is not None and warm.alive() and not spec.get("resume") else None
    if not ai.accepting_children():
        bk.kill(proc)
        return "cancelled", "", "quitting", {}
    message = json.dumps({"type": "user", "message": {"role": "user", "content": [{"type": "text", "text": spec["prompt"]}]}})
    err_tail: deque = deque(maxlen=20)
    launch = None
    try:
        launch = _launch_for(spec)
        spec["launch"] = launch
        if proc is None:
            try:
                argv = launch.argv(agent._claude_bin(), spec["session"], spec["resume"])
            except FileNotFoundError:
                return "error", "", "no claude CLI", {}
            env = agent._spawn_env()
            env["MAX_THINKING_TOKENS"] = "0"
            proc = bk.spawn_cli(argv, spec["cwd"], env)
            if not ai.child_started(proc):
                return "cancelled", "", "quitting", {}
        rows: queue.Queue = queue.Queue()

        def pump():
            try:
                proc.stdin.write(message + "\n")
                proc.stdin.close()
            except OSError:
                pass
            for line in proc.stdout:
                try:
                    rows.put(json.loads(line))
                except ValueError:
                    continue
            rows.put(None)

        def errs():
            for line in proc.stderr:
                err_tail.append(line.strip()[:200])

        threading.Thread(target=pump, name="call-answer-read", daemon=True).start()
        threading.Thread(target=errs, name="call-answer-err", daemon=True).start()
        start, slow_told = time.monotonic(), False
        reader = StreamReader(on_text, spec.get("on_status"), getattr(launch, "workspace", ""))
        status = "error"
        while True:
            if cancel.is_set():
                status = "cancelled"
                break
            spent = time.monotonic() - start
            if spent >= give_up_s:
                status = "timeout"
                break
            if spent >= slow_s and not slow_told:
                slow_told = True
                on_slow()
            try:
                row = rows.get(timeout=0.2)
            except queue.Empty:
                continue
            if row is None:
                status = "done"
                break
            reader.feed(row)
        text, meta = reader.answer()
        info = {"steps": list(reader.steps)}
        if status == "done":
            if not text:
                proc.wait(timeout=5)
                if reader.final is not None or reader.text:
                    return "none", "", "", {**info, "tried": bk.tried_line(reader.steps)}
                why = reader.error or "exit %s: %s" % (proc.returncode, " | ".join(err_tail)[-300:] or "no output")
                return "error", "", why, info
            raw = (reader.final if reader.final is not None else reader.text) or ""
            note = no_answer_note(raw.strip().split("\n")[0]) if raw.strip() else None
            if note is not None or is_no_answer(text):
                return "none", "", "", {**info, "tried": note or bk.tried_line(reader.steps)}
            info.update(reader.label("ok", text, meta))
            return "ok", text, "", info
        if text:
            info.update(reader.label("timeout" if status == "timeout" else "partial", text, meta))
        info["tried"] = bk.tried_line(reader.steps)
        return status, text, "", info
    except (OSError, subprocess.TimeoutExpired) as exc:
        return "error", "", type(exc).__name__, {}
    finally:
        if proc is not None:
            bk.kill(proc)
            if proc.returncode is None:
                logger.warning("call answers: a stopped breakout (pid %s) did not exit", proc.pid)


def remove_session_files(session: str) -> int:
    """A breakout's transcript files (any project folder); how many."""
    if not session or not all(c.isalnum() or c == "-" for c in session):
        return 0
    root = chats_root()
    n = 0
    for path in glob.glob(os.path.join(root, "*", session + ".jsonl")) if root else []:
        try:
            os.remove(path)
            n += 1
        except OSError:
            pass
    return n


# ---- the questions and their runs ----------------------------------------------------------


def _line_writer(vid: str, text: str) -> None:
    from fused_render import browser_listen

    browser_listen.note_line(vid, text)


def _lines_for(vid: str) -> list[dict]:
    """The tab's last ~90 s (a lookup's context, D1800)."""
    job = lp._JOB.get("job")
    return job.lines_for(vid, span=CONTEXT_S) if job is not None else []


def _tab_open(vid: str) -> bool:
    """The tab's listening has not ended (starting, listening, or a passing
    error): its questions stay on screen."""
    from fused_render import browser_listen

    with browser_listen._LOCK:
        sessions = [s for (_o, v), s in browser_listen._SESSIONS.items() if v == vid]
    return any(not s._closed for s in sessions)


def call_facts(vid: str) -> dict:
    """`{site, url, people, me}` of the tab's call (never transcript text)."""
    from fused_render import browser_listen

    with browser_listen._LOCK:
        sessions = [s for (_o, v), s in browser_listen._SESSIONS.items() if v == vid and not s._closed]
    if not sessions:
        return {}
    s = sessions[0]
    try:
        people = s.ended_facts("", False).get("speakers") or []
    except Exception:  # noqa: BLE001
        people = []
    return {"site": s.site, "url": getattr(s, "url", "") or "", "people": people, "me": getattr(s, "_me", "") or ""}


def _new_task_chat(folder: str, title: str, text: str) -> str:
    from fused_render import browser_call_chat

    return browser_call_chat.Chat().create(folder, title, text)


#: The transcript a breakout is handed (seconds).
CONTEXT_S = 90.0
#: Mentions of the person kept per tab (the live view's quiet line).
MAX_MENTIONS = 6


def _approaches_from(tri: dict) -> list[dict]:
    """The ways to answer, best first, each a DIFFERENT source (D1800)."""
    out, seen = [], set()
    best = tri.get("best_source")
    if best in SOURCE_LABELS:
        out.append({"kind": best, "label": SOURCE_LABELS[best][0]})
        seen.add(best)
    for a in tri.get("alternatives") or []:
        src = a.get("source") if isinstance(a, dict) else None
        if src not in SOURCE_LABELS or src in seen or ({src, *seen} >= {"notes", "chats"}
                                                         and best not in ("notes", "chats")):
            continue
        seen.add(src)
        label = _bare(lp._label(a.get("label")) or SOURCE_LABELS[src][0])
        out.append({"kind": src, "label": label})
    return out[:lp.MAX_APPROACHES + 1]


def _bare(label: str) -> str:
    """A way's label without a trailing "instead" (the block adds it)."""
    label = str(label or "").strip()
    return label[:-len(" instead")].rstrip() if label.lower().endswith(" instead") else label


class Answers:
    """The per-process store and pool (module docstring). Every outside
    effect is a parameter so a test drives it synchronously: `runner` the
    breakout turn (`cli_runner`'s signature), `clock`, `spawn(fn)`,
    `later(delay, fn)`, `gate(vid)` the tab's switch (the privacy gate),
    `shown(vid)` its listening not ended (what stays on screen), `on()` the
    runs' preferences, `shown_on()` the questions' preferences, `roots()`,
    `cwd(vid)`, `lines(vid)`, `note(vid, text)`, `forget(session)`, `warm`
    (a `browser_call_breakout.Prewarm`), `facts(vid)`, `new_chat(folder,
    title, text)` ("Do it in a chat"), `dismissals` (the local "Not for me"
    list)."""

    def __init__(self, runner=None, clock=time.time, spawn=None, later=None, gate=None, shown=None,
                 on=None, shown_on=None, roots=None, cwd=None, lines=None, note=None, forget=None,
                 warm=None, facts=None, new_chat=None, dismissals=None):
        self.runner = runner or cli_runner
        self.clock = clock
        self.spawn = spawn or (lambda fn: threading.Thread(target=fn, name="call-answer", daemon=True).start())
        self.later = later or lp.Job._timer
        self.gate = gate or lp._tab_on
        self.shown = shown or _tab_open
        self.on = on or enabled
        self.shown_on = shown_on or lp.enabled
        self.roots = roots or breakout_roots
        self.cwd = cwd or breakout_cwd
        self.lines = lines or _lines_for
        self.note = note or _line_writer
        self.forget = forget or remove_session_files
        if warm is None and runner is None:
            from fused_render import browser_call_breakout as bk

            warm = bk.Prewarm(on=lambda: self.on())
        self.warm = warm
        self.facts = facts or (call_facts if runner is None else (lambda vid: {}))
        self.new_chat = new_chat or _new_task_chat
        self.dismissals = dismissals
        self.lock = threading.RLock()
        self.qs: dict[str, dict] = {}
        self.record: dict[str, list] = {}
        self.mentions: dict[str, list] = {}
        self.items: dict[str, list] = {}
        self.sensitivity: dict[str, str] = {}
        self.launches: dict[str, object] = {}
        self.screen_offers: dict[str, set] = {}
        self.waiting: list[dict] = []
        self.running: dict[str, dict] = {}
        self.started: deque = deque()
        self.salt = uuid.uuid4().hex[:6]
        self.seq = 0
        self.capped_logged = False

    # -- events from browser_listen (state only; lines go to browser_live_pills)
    def on_event(self, ev: dict) -> None:
        if not isinstance(ev, dict) or ev.get("type") != "state":
            return
        vid = str(ev.get("tab") or "")
        state = ev.get("state")
        if state == "off":
            self.tab_off(vid)
        elif state in ("starting", "listening"):
            if state == "starting":
                with self.lock:
                    if not any(q["vid"] == vid for q in self.qs.values()):
                        self.record[vid] = []   # a new call on this tab: a new record
                        self.mentions[vid] = []
                        self.items[vid] = []
            # START EARLY: the tab's breakout process waits ready (D1800).
            if self.warm is not None and self.on():
                self.warm.ensure(vid)

    # -- the question's life (browser_live_pills calls these)
    def new(self, vid: str, site: str, who: str, text: str, t: float | None = None,
            approaches: list[dict] | None = None) -> str:
        """Put a question up NOW (its line, "pending", local ways to answer);
        its id, or "" when off, the switch is off, or it repeats one shown
        lately (which then comes back to the top). The older path: the
        triage path is `surface`."""
        if not self.shown_on() or not self.gate(vid):
            return ""
        now = self.clock()
        text = lp._clean(text, 240)
        if not text:
            return ""
        key = _norm(text)
        with self.lock:
            dup = self._repeat_of(vid, key, now, None)
            if dup is not None:
                self._bump(dup, now)
                logger.info("call questions: %s asked again, shown once", dup["id"])
                return ""
            q = self._make(vid, site, who, text, t if t is not None else now, key,
                           approaches or lp.local_approaches(text), PENDING)
        # A slow or silent small model must not hold the answer back.
        self.later(FALLBACK_S, lambda: self._fallback(q["id"]))
        return q["id"]

    def _make(self, vid, site, who, text, t, key, approaches, state, **extra) -> dict:
        self.seq += 1
        qid = f"q{self.salt}{self.seq}"
        now = self.clock()
        q = {"id": qid, "vid": vid, "site": site, "who": lp._clean(who, 60) or "Someone",
             "question": text, "t": float(t), "state": state,
             "for_person": None, "instant": "", "kind": "question", "mode": None, "quiet": False,
             "task": None, "ambiguous": "", "task_chat": "", "remind": False, "opened": False,
             "approaches": [dict(a) for a in approaches][:lp.MAX_APPROACHES + 1],
             "answers": [], "session": "", "session_ok": False, "added": False,
             "changed": now, "dismissed": False, "key": key, "heard": key, "queue": []}
        q.update(extra)
        self.qs[qid] = q
        rows = self.record.setdefault(vid, [])
        rows.append(q)
        del rows[:-RECORD_MAX]
        return q

    def surface(self, vid: str, site: str, who: str, tri: dict, decision: dict, t: float | None = None,
                heard: str = "") -> str:
        """THE TRIAGE PATH (D1800): a turn the triage decided to SHOW comes
        up READY as a question or a task block, with its mode: "instant" (the
        quick take is the answer; nothing runs), "lookup" / "web" (the best
        source runs at once), "heads_up" (talking points, never an answer
        for the person), "plan" (a task: a look-only plan; nothing is ever
        executed). Its id, or "" (off, switch off, a repeat)."""
        if not self.shown_on() or not self.gate(vid):
            return ""
        now = self.clock()
        text = lp._clean(tri.get("restated") or heard, 240)
        if not text:
            return ""
        key = _norm(text)
        mode = decision.get("mode") or "lookup"
        with self.lock:
            dup = self._repeat_of(vid, key, now, None)
            if dup is not None:
                self._bump(dup, now)
                return ""
            approaches = [] if mode == "instant" else _approaches_from(tri)
            if mode not in ("instant",) and not approaches:
                approaches = [{"kind": "web" if mode == "web" else "code", "label": SOURCE_LABELS[
                    "web" if mode == "web" else "code"][0]}]
            q = self._make(vid, site, who, text, t if t is not None else now, key, approaches, READY,
                           for_person=True, mode=mode, quiet=bool(decision.get("quiet")),
                           kind="task" if decision.get("block") == "task" else "question",
                           task=tri.get("task"), ambiguous=lp._clean(tri.get("ambiguous"), 120),
                           screen=tri.get("screen") if isinstance(tri.get("screen"), dict) else None)
            if heard:
                q["heard"] = _norm(heard)
            quick = lp._clean(tri.get("quick_take"), MAX_ANSWER)
            # An instant fact the app works out itself (the clock, arithmetic,
            # a known zone or unit) is the quick take, "Solid" (D1802); the
            # model's own stays "Likely" at best.
            done = _computed(text, heard) if mode == "instant" else None
            if done:
                q["instant"] = done["text"]
                q["answers"].append({"kind": "quick", "label": "Quick take", "state": ANSWERED,
                                     "text": done["text"], "note": "", "conf": _quick_label(True, True),
                                     "conf_why": "Worked out on this Mac", "sources": [_computed_source(done["ref"])],
                                     "status": "", "steps": []})
            elif quick:
                label = "likely" if mode == "instant" and tri.get("needs") == "instant_fact" else "guess"
                q["instant"] = quick
                q["answers"].append({"kind": "quick", "label": "Quick take", "state": ANSWERED,
                                     "text": _prefixed(quick, label), "note": "",
                                     "conf": label, "conf_why": "Worked out from the call" if label == "likely"
                                     else "No source read", "sources": [], "status": "", "steps": []})
            if q["kind"] == "task":
                self.items.setdefault(vid, []).append(
                    {"owner": "me", "what": (q["task"] or {}).get("what") or text,
                     "due": (q["task"] or {}).get("due") or "", "who": q["who"], "qid": q["id"]})
        logger.info("call questions: %s up (%s, %s%s)", q["id"], q["kind"], mode, ", quiet" if q["quiet"] else "")
        if mode not in ("instant", "offer") and self.on():
            self.run(q["id"], 0, auto=True)
        return q["id"]

    def offer_screen(self, vid: str, offer: dict) -> str:
        """Something on the shared screen is for the person (`browser_call_
        screen.actionable`): by the tab's sensitivity, a block that ASKS
        ("want me to check?", nothing runs until tapped), or a mention."""
        reason = str(offer.get("reason") or "")
        level = self.level(vid)
        with self.lock:
            seen = self.screen_offers.setdefault(vid, set())
            key = str(offer.get("key") or offer.get("text") or "")
            if key in seen:
                return ""
            seen.add(key)
        if reason == "names you":
            self.mention(vid, "On screen", offer.get("text") or "")
            return ""
        if (reason == "error in your work" and level == "quiet") or (
                reason == "link being discussed" and level != "everything"):
            return ""
        site = next((q["site"] for q in self.qs.values() if q["vid"] == vid), "") or \
            str((self.facts(vid) or {}).get("site") or "")
        tri = {"restated": offer.get("text") or "", "best_source": "page",
               "alternatives": [{"source": "code", "label": SOURCE_LABELS["code"][0]},
                                {"source": "github", "label": SOURCE_LABELS["github"][0]}]}
        return self.surface(vid, site, "On screen", tri, {"action": "show", "block": "question", "mode": "offer",
                                                          "quiet": False})

    def mention(self, vid: str, who: str, text: str) -> None:
        """The person's name said with nothing asked of them: a quiet line in
        the live view, never a block."""
        if not self.shown_on() or not self.gate(vid):
            return
        text = lp._clean(text, 160)
        if not text:
            return
        with self.lock:
            rows = self.mentions.setdefault(vid, [])
            rows.append({"who": lp._clean(who, 60) or "Someone", "text": text, "t": self.clock()})
            del rows[:-MAX_MENTIONS]

    def note_item(self, vid: str, item: dict) -> None:
        """An action item (my commitment, a task for me) for the call's notes."""
        if not isinstance(item, dict) or not item.get("what"):
            return
        with self.lock:
            self.items.setdefault(vid, []).append({"owner": str(item.get("owner") or "me")[:60],
                                                   "what": lp._clean(item.get("what"), 200),
                                                   "due": lp._clean(item.get("due"), 60), "who": "", "qid": ""})
            del self.items[vid][:-RECORD_MAX]

    def _repeat_of(self, vid: str, key: str, now: float, qid: str | None) -> dict | None:
        """The question shown lately that `key` repeats, or None."""
        for q in self.qs.values():
            if q["vid"] != vid or q["id"] == qid or now - q["changed"] > REPEAT_S:
                continue
            for k in (q["key"], q["heard"]):
                if difflib.SequenceMatcher(None, k, key).ratio() >= REPEAT_RATIO:
                    return q
        return None

    @staticmethod
    def _bump(q: dict, now: float) -> None:
        """Asked again: the question shown comes back to the top (shown once)."""
        q.update(t=now, changed=now, dismissed=False)

    def _auto(self, qid: str) -> None:
        """Run the best way by itself, once, when the question is for the
        person and nothing answers it yet (the cost guard: not for small
        talk, once per question, not when the call itself answered it)."""
        with self.lock:
            q = self.qs.get(qid)
            if (q is None or q["dismissed"] or q["added"] or q["answers"] or not q["approaches"]
                    or q["for_person"] is False or q["instant"]):
                return
            if q["for_person"] is None and lp.is_social(q["question"]):
                return
        if self.on():
            self.run(qid, 0, auto=True)

    def _fallback(self, qid: str) -> None:
        with self.lock:
            q = self.qs.get(qid)
            if q is None or q["state"] != PENDING:
                return
        logger.info("call questions: %s small model slow, the local best way runs", qid)
        self._auto(qid)

    def fill(self, qid: str, parsed: dict) -> None:
        """The small model's answer (the older path): the restated question,
        whether it is for the person, the instant answer, the ranked ways."""
        with self.lock:
            q = self.qs.get(qid)
            if q is None or q["state"] != PENDING:
                return
            question = lp._clean(parsed.get("question"), 240) or q["question"]
            key = _norm(question)
            dup = self._repeat_of(q["vid"], key, self.clock(), qid)
            if dup is not None and not q["answers"]:
                self._bump(dup, self.clock())
                self._forget_q(qid)
                logger.info("call questions: %s block removed (same as %s)", qid, dup["id"])
                return
            approaches = [dict(a) for a in parsed.get("approaches") or [] if isinstance(a, dict)]
            q.update(question=question, key=key, state=READY, changed=self.clock(),
                     for_person=parsed.get("for_person") is not False,
                     instant=lp._clean(parsed.get("instant"), MAX_ANSWER))
            if approaches:
                q["approaches"] = approaches[:lp.MAX_APPROACHES]
            if q["instant"] and not any(a["kind"] == "instant" for a in q["answers"]):
                q["answers"].insert(0, {"kind": "instant", "label": "From the call", "state": ANSWERED,
                                        "text": q["instant"], "note": ""})
        self._auto(qid)

    def fail(self, qid: str, reason: str = "") -> None:
        """No model answer: the question keeps its local ways, and the best runs."""
        with self.lock:
            q = self.qs.get(qid)
            if q is None or q["state"] != PENDING:
                return
            q.update(state=READY, changed=self.clock())
        logger.info("call questions: %s kept its local ways (%s)", qid, reason or "no model answer")
        self._auto(qid)

    def drop(self, qid: str) -> None:
        """The model heard no question: the block STAYS (the person decides),
        nothing runs by itself."""
        with self.lock:
            q = self.qs.get(qid)
            if q is None or q["state"] != PENDING:
                return
            q.update(state=READY, for_person=False, changed=self.clock())
        logger.info("call questions: %s not a question for the person; kept, no lookup", qid)

    def retract(self, qid: str, why: str = "resolved on the call") -> None:
        """The call answered it itself (the speaker, a few seconds later): the
        block fades with a note, its run stops."""
        with self.lock:
            q = self.qs.get(qid)
            if q is None or q["added"]:
                return
            self._cancel_q(q, note="Resolved on the call")
            q.update(resolved=why, changed=self.clock())

    def _forget_q(self, qid: str) -> None:
        q = self.qs.pop(qid, None)
        if q is not None:
            rows = self.record.get(q["vid"]) or []
            if q in rows:
                rows.remove(q)

    # -- the person's actions
    def act(self, qid: str, op: str, approach: int | None = None, text: str = "") -> dict:
        """One button of the block: "run" (a way to answer; "do this instead"
        cancels the run going), "retry", "expand", "shorter", "ask" (a typed
        follow-up), "dismiss", "not_for_me" (dismiss + the local few-shot
        list), "added" (Add to chat), "opened" (the breakout window), "remind"
        (after the call), "do_it" (a task: a NEW normal chat in its folder,
        with the plan; it asks before every change, as any chat does)."""
        if op == "dismiss":
            return {"ok": self.dismiss(qid)}
        if op == "not_for_me":
            return {"ok": self.not_for_me(qid)}
        if op == "added":
            return {"ok": self.added(qid)}
        if op in ("opened", "remind"):
            with self.lock:
                q = self.qs.get(qid)
                if q is None:
                    return {"ok": False, "error": "This question is gone."}
                q[op] = True
                q["changed"] = self.clock()
            return {"ok": True}
        if op == "do_it":
            return self.do_it(qid)
        with self.lock:
            q = self.qs.get(qid)
            if q is None or q["dismissed"] or q["added"]:
                return {"ok": False, "error": "This question is gone."}
            if op == "retry":
                last = next((a for a in reversed(q["answers"]) if a["kind"] not in ("instant", "quick")), None)
                if last is None:
                    op, approach = "run", 0
                elif last["kind"] in FOLLOW_UPS or last["kind"] == "ask":
                    op, text = last["kind"], last.get("ask", "")
                else:
                    op = "run"
                    approach = next((i for i, a in enumerate(q["approaches"]) if a["kind"] == last["kind"]), 0)
        if op == "run":
            return self.run(qid, int(approach or 0))
        if op in FOLLOW_UPS or op == "ask":
            return self.follow(qid, op, text)
        return {"ok": False, "error": "Unknown action."}

    def _handoff(self, q: dict, task: str) -> dict:
        return {"ok": False, "handoff": True, "prompt": handoff_prompt(q, task)}

    def _admit(self, q: dict, task: str) -> dict | None:
        """The gates and the hourly cap before a run; None = go."""
        if not self.on():
            return self._handoff(q, task)
        if not self.gate(q["vid"]):
            return {"ok": False, "error": "Listening stopped."}
        now = self.clock()
        while self.started and now - self.started[0] > 3600:
            self.started.popleft()
        if len(self.started) >= ANSWERS_PER_HOUR:
            if not self.capped_logged:
                logger.info("call answers: hourly cap reached")
                self.capped_logged = True
            return {"capped": True, **self._handoff(q, task)}
        self.started.append(now)
        self.capped_logged = False
        return None

    def _ctx(self, q: dict) -> dict:
        """What the first message carries besides the transcript."""
        try:
            facts = dict(self.facts(q["vid"]) or {})
        except Exception:  # noqa: BLE001
            facts = {}
        launch = self.launches.get(q["vid"])
        facts["folders"] = list(getattr(launch, "folders", []) or [])
        earlier = []
        for o in self.record.get(q["vid"], []):
            if o is q:
                break
            best = next((a for a in reversed(o["answers"]) if a["state"] == ANSWERED), None)
            earlier.append("%s: %s%s" % (o["who"], o["question"], (" \u2192 " + " ".join(best["text"].split())[:160])
                                         if best else ""))
        facts["earlier"] = earlier
        facts["screen"] = self.screen_lines(q["vid"])
        if isinstance(q.get("screen"), dict):
            facts["picture"] = q["screen"].get("image") or ""
        return facts

    @staticmethod
    def screen_lines(vid: str) -> list[str]:
        """The last few screen reads of the call (text only; D1800)."""
        try:
            from fused_render import browser_call_screen as cs

            return cs.context_lines(vid)[-3:]
        except Exception:  # noqa: BLE001
            return []

    def run(self, qid: str, approach: int, auto: bool = False) -> dict:
        """Answer a question one way (its breakout): the run going on it is
        cancelled and replaced ("do this instead")."""
        with self.lock:
            q = self.qs.get(qid)
            if q is None or q["dismissed"] or q["added"]:
                return {"ok": False, "error": "This question is gone."}
            if not (0 <= approach < len(q["approaches"])):
                return {"ok": False, "error": "Not a way to answer this."}
            way = q["approaches"][approach]
            stop = self._admit(q, way["label"])
            if stop is not None:
                if stop.get("capped") and auto:
                    q["answers"].append({"kind": way["kind"], "label": way["label"], "state": CAPPED,
                                         "text": "", "note": "Hourly limit reached"})
                    del q["answers"][:-MAX_ANSWERS]
                    q["changed"] = self.clock()
                return stop
            self._cancel_q(q, note="Replaced")
            roots = self.roots()
            resume = q["session_ok"]
            if not resume:
                q["session"] = str(uuid.uuid4())
            launch = self.launches.get(q["vid"])
            prompt = (instead_prompt(way["kind"], way["label"], roots, getattr(launch, "folders", ()) or ())
                      if resume else first_prompt(q, way["kind"], way["label"], roots, self.lines(q["vid"]),
                                                  self._ctx(q)))
            self._enqueue(q, {"kind": way["kind"], "label": way["label"]}, prompt, resume, auto)
        self.pump()
        return {"ok": True}

    def follow(self, qid: str, op: str, text: str = "") -> dict:
        """A follow-up on the question's own breakout (resumed): it waits
        behind the run going on that question."""
        text = " ".join(str(text or "").split())[:300]
        with self.lock:
            q = self.qs.get(qid)
            if q is None or q["dismissed"] or q["added"]:
                return {"ok": False, "error": "This question is gone."}
            if op == "ask" and not text:
                return {"ok": False, "error": "Nothing to ask."}
            stop = self._admit(q, text or FOLLOW_UPS.get(op, ""))
            if stop is not None:
                return stop
            roots = self.roots()
            label = {"expand": "More detail", "shorter": "Shorter", "ask": text}[op]
            behind = self._busy(q)
            ask = FOLLOW_UPS.get(op) or (f"Follow-up from me: {text}\nSame shape: the answer first, at most 3 "
                                         "short lines, then \"Source: \u2026\".")
            way = q["approaches"][0] if q["approaches"] else {"kind": "web", "label": SOURCE_LABELS["web"][0]}
            fresh = first_prompt(q, way["kind"], way["label"], roots, self.lines(q["vid"]), self._ctx(q))
            if q["instant"]:
                fresh += f"\n\nThe quick take was: \u201c{q['instant']}\u201d."
            fresh += "\n\n" + ask
            resume = q["session_ok"] or behind
            if not resume:
                q["session"] = str(uuid.uuid4())
            entry = {"kind": op, "label": label}
            if op == "ask":
                entry["ask"] = text
            self._enqueue(q, entry, ask if resume else fresh, resume, False, behind=behind, fresh=fresh)
        self.pump()
        return {"ok": True}

    def _busy(self, q: dict) -> bool:
        return q["id"] in self.running or any(j["qid"] == q["id"] for j in self.waiting) or bool(q["queue"])

    def _enqueue(self, q: dict, entry: dict, prompt: str, resume: bool, auto: bool, behind: bool = False,
                 fresh: str = "") -> None:
        now = self.clock()
        entry.update(state=QUEUED, text="", note="", status="", steps=[], conf="", conf_why="", sources=[])
        q["answers"].append(entry)
        del q["answers"][:-MAX_ANSWERS]
        q["changed"] = now
        job = {"qid": q["id"], "vid": q["vid"], "at": now, "cancel": threading.Event(), "entry": entry,
               "prompt": prompt, "resume": resume, "session": q["session"], "auto": auto, "fresh": fresh}
        if behind:
            q["queue"].append(job)          # after the run going on this question
        else:
            self.waiting.insert(0, job)     # newest first

    def _cancel_q(self, q: dict, note: str) -> None:
        """Stop what runs or waits on one question (its answers say `note`)."""
        jobs = [j for j in self.waiting if j["qid"] == q["id"]] + q["queue"]
        self.waiting = [j for j in self.waiting if j["qid"] != q["id"]]
        q["queue"] = []
        running = self.running.get(q["id"])
        if running is not None:
            jobs.append(running)
        for j in jobs:
            j["cancel"].set()
            if j["entry"]["state"] in RUNNING_STATES:
                j["entry"].update(state=STOPPED, note=note, status="")

    def pump(self) -> None:
        """Start waiting runs while fewer than MAX_PARALLEL run (one per question)."""
        start = []
        with self.lock:
            now = self.clock()
            for j in [j for j in self.waiting if now - j["at"] > STALE_S]:
                j["entry"].update(state=GAVEUP, note="Too many questions at once")
                logger.info("call answers: %s run dropped (waited over %ds)", j["qid"], STALE_S)
            self.waiting = [j for j in self.waiting if now - j["at"] <= STALE_S]
            for j in list(self.waiting):
                if len(self.running) >= MAX_PARALLEL:
                    break
                if j["qid"] in self.running:
                    continue
                self.waiting.remove(j)
                q = self.qs.get(j["qid"])
                if q is None or q["dismissed"] or q["added"] or j["cancel"].is_set():
                    continue
                # THE PRIVACY GATE, right before anything leaves (D1793).
                if not self.on() or not self.gate(j["vid"]):
                    j["entry"].update(state=GAVEUP, note="Listening stopped")
                    continue
                if not j["resume"] and self.warm is not None:
                    # A WARM process: its session id is the question's now.
                    w = self.warm.take(j["vid"])
                    if w is not None:
                        j["warm"] = w
                        j["session"] = q["session"] = w.session
                        self.launches[j["vid"]] = w.launch
                self.running[j["qid"]] = j
                j["entry"]["state"] = LOOKING
                q["changed"] = now
                start.append(j)
        for j in start:
            logger.info("call answers: %s breakout %s (%s%s%s)", j["qid"], "resumed" if j["resume"] else "started",
                        j["entry"]["kind"], ", warm" if j.get("warm") else "", ", by itself" if j["auto"] else "")
            self.spawn(lambda j=j: self._run(j))

    def _run(self, job: dict) -> None:
        qid, entry = job["qid"], job["entry"]
        t0 = time.monotonic()
        first = [True]

        def on_text(text: str) -> None:
            with self.lock:
                q = self.qs.get(qid)
                if q is not None and entry["state"] in (LOOKING, SLOW) and not job["cancel"].is_set():
                    if first[0] and text:
                        first[0] = False
                        logger.info("call answers: %s first words in %.1fs", qid, time.monotonic() - t0)
                    entry["text"] = str(text or "")[:MAX_ANSWER]
                    q["changed"] = self.clock()

        def on_status(words: str) -> None:
            with self.lock:
                q = self.qs.get(qid)
                if q is not None and entry["state"] in (LOOKING, SLOW):
                    entry["status"] = words
                    entry.setdefault("steps", []).append(words)
                    del entry["steps"][:-8]
                    q["changed"] = self.clock()

        def on_slow() -> None:
            with self.lock:
                if entry["state"] == LOOKING:
                    entry["state"] = SLOW
                    q = self.qs.get(qid)
                    if q is not None:
                        q["changed"] = self.clock()

        try:
            spec = {"prompt": job["prompt"], "roots": self.roots(), "cwd": self.cwd(job["vid"]),
                    "session": job["session"], "resume": job["resume"], "vid": job["vid"],
                    "warm": job.get("warm"), "launch": self.launches.get(job["vid"]), "on_status": on_status}
            got = self.runner(spec, on_text, on_slow, job["cancel"])
            status, text, why, meta = (tuple(got) + ("", {}))[:4]
            meta = meta if isinstance(meta, dict) else {}
            if spec.get("launch") is not None:
                self.launches[job["vid"]] = spec["launch"]
        except Exception as exc:  # noqa: BLE001 — a failed run says so on its question
            status, text, why, meta = "error", "", type(exc).__name__, {}
        took = time.monotonic() - t0
        with self.lock:
            if self.running.get(qid) is job:
                self.running.pop(qid, None)
            q = self.qs.get(qid)
            conf = {"conf": meta.get("label") or "", "conf_why": meta.get("why") or "",
                    "sources": list(meta.get("sources") or [])[:6], "status": ""}
            if status == "cancelled" or job["cancel"].is_set():
                logger.info("call answers: %s breakout cancelled after %.1fs", qid, took)
            elif q is None:
                pass
            elif status == "ok" and text and not is_no_answer(text):
                label = conf["conf"] or "guess"
                entry.update(state=ANSWERED, text=_prefixed(text, label)[:MAX_ANSWER], note="", **conf)
                q["session_ok"] = True
                self._mark_breakout(q["session"])
                logger.info("call answers: %s answered in %.1fs (%s)", qid, took, label)
                self._note(q, text, label)
            elif status in ("ok", "none"):
                entry.update(state=NONE, text="", note=meta.get("tried") or "Found nothing", **conf)
                q["session_ok"] = True
                self._mark_breakout(q["session"])
                logger.info("call answers: %s nothing found (%.1fs)", qid, took)
            elif status == "timeout":
                # The partial answer stays, labelled no better than "Needs more research".
                partial = (text or "").strip()
                entry.update(state=GAVEUP, text=_prefixed(partial, "research")[:MAX_ANSWER] if partial else "",
                             note="Stopped at %ds" % int(GIVE_UP_S) + (" \u2014 partial answer" if partial
                                                                       else ": " + (meta.get("tried") or "nothing found")),
                             **{**conf, "conf": "research" if partial else ""})
                q["session_ok"] = bool(partial) or q["session_ok"]
                logger.info("call answers: %s breakout timed out at %.0fs", qid, took)
            else:
                entry.update(state=GAVEUP, note="Couldn't look this up", **conf)
                logger.info("call answers: %s breakout failed (%s)", qid, why or "error")
            if q is not None:
                q["changed"] = self.clock()
                if q["queue"] and not job["cancel"].is_set():
                    nxt = q["queue"].pop(0)
                    nxt["at"] = self.clock()
                    if not q["session_ok"]:
                        q["session"] = str(uuid.uuid4())
                        nxt.update(resume=False, session=q["session"], prompt=nxt["fresh"] or nxt["prompt"])
                    else:
                        nxt["session"] = q["session"]
                    self.waiting.insert(0, nxt)
        self.pump()

    @staticmethod
    def _mark_breakout(session: str) -> None:
        """File the session as a breakout (hidden from Tasks; the breakout
        window may resume it read-only, `breakout: "resume"`)."""
        if not session:
            return
        try:
            from fused_render import tasks_store

            tasks_store.mark_breakout(session)
        except Exception:  # noqa: BLE001 — its folder hides it anyway
            logger.debug("call answers: breakout not marked", exc_info=True)

    def _note(self, q: dict, text: str, label: str = "") -> None:
        try:
            word = DISPLAY.get(label, "")
            self.note(q["vid"], "Answered for you%s: %s \u2014 %s" % (
                f" ({word})" if word else "", q["question"], " ".join(text.split())[:300]))
        except Exception:  # noqa: BLE001 — the record is a nicety
            logger.debug("call answers: note failed", exc_info=True)

    def dismiss(self, qid: str) -> bool:
        with self.lock:
            q = self.qs.get(qid)
            if q is None:
                return False
            q["dismissed"] = True
            self._cancel_q(q, note="Dismissed")
        logger.info("call questions: %s block removed (dismissed)", qid)
        return True

    def not_for_me(self, qid: str) -> bool:
        """"Not for me": dismissed, and its words join the local few-shot
        list the triage reads (text only, on this Mac, capped)."""
        with self.lock:
            q = self.qs.get(qid)
            text = q["question"] if q else ""
        if not self.dismiss(qid):
            return False
        try:
            store = self.dismissals
            if store is None:
                from fused_render import browser_call_triage as tr

                store = self.dismissals = tr.Dismissals(tr.default_path())
            store.add(text)
        except Exception:  # noqa: BLE001 — the dismissal itself is what matters
            logger.debug("call questions: dismissal not kept", exc_info=True)
        return True

    def added(self, qid: str) -> bool:
        """"Add to chat" was pressed: the chat has it now; the breakout window
        closes (its session stays openable from the call, D1800)."""
        with self.lock:
            q = self.qs.get(qid)
            if q is None:
                return False
            q.update(added=True, changed=self.clock())
            self._cancel_q(q, note="Added to chat")
        logger.info("call questions: %s added to chat", qid)
        return True

    def do_it(self, qid: str) -> dict:
        """A task's "Do it": a NEW normal chat in the right folder (listed in
        Tasks, tagged "From the call"), carrying the task, its plan and what
        was found. That chat has the normal tools and asks before every
        change, as any chat does; nothing runs here."""
        with self.lock:
            q = self.qs.get(qid)
            if q is None or q["dismissed"]:
                return {"ok": False, "error": "This task is gone."}
            if q["task_chat"]:
                return {"ok": True, "entry": q["task_chat"]}
            plan = next((a["text"] for a in reversed(q["answers"]) if a["state"] == ANSWERED
                         and a["kind"] != "quick"), "")
            launch = self.launches.get(q["vid"])
            folder = getattr(launch, "first", "") or (getattr(launch, "folders", None) or [""])[0] \
                or workspace_root()
            task = q.get("task") or {}
            text = (f"[From the call] {q['who']} asked me to: {task.get('what') or q['question']}"
                    + (f" (due {task['due']})" if task.get("due") else "") + "\n"
                    + (f"Mentioned: {'; '.join(task.get('artifacts') or [])}\n" if task.get("artifacts") else "")
                    + (f"A look-only breakout planned it:\n{plan}\n" if plan else "")
                    + "Check the plan against the code first, then do it. Ask me before anything you change.")
            title = (task.get("what") or q["question"])[:80]
        try:
            entry = self.new_chat(folder, title, text)
        except Exception as exc:  # noqa: BLE001
            return {"ok": False, "error": str(exc)[:200] or "Could not start the chat."}
        with self.lock:
            q["task_chat"] = entry or "started"
            q["changed"] = self.clock()
            for it in self.items.get(q["vid"], []):
                if it.get("qid") == qid:
                    it["chat"] = entry
        logger.info("call questions: %s handed to a new chat", qid)
        return {"ok": True, "entry": entry}

    def _close_sessions(self, sessions) -> None:
        for s in sessions:
            if s:
                try:
                    self.forget(s)
                except Exception:  # noqa: BLE001 — retention removes it otherwise
                    logger.debug("call answers: session cleanup failed", exc_info=True)

    # -- reading
    def questions_for(self, site: str) -> list[dict]:
        """The questions the panel and the page show for `site`: tabs whose
        listening has not ended, oldest first, MAX_SHOWN at most."""
        now = self.clock()
        with self.lock:
            for qid in [k for k, q in self.qs.items()
                        if now - q["changed"] > QUESTION_TTL_S and not self._busy(q)]:
                logger.info("call questions: %s block removed (10 minutes)", qid)
                self.qs.pop(qid, None)      # the record keeps it
            rows = [q for q in self.qs.values() if q["site"] == site and not q["dismissed"]]
            rows = [public(q, self.cwd_of(q)) for q in rows if self.shown(q["vid"])]
        rows.sort(key=lambda q: q["t"])
        return rows[-MAX_SHOWN:]

    def cwd_of(self, q: dict) -> str:
        try:
            return os.path.join(breakouts_home(), safe_vid(q["vid"])) if self.runner is cli_runner else \
                str(self.cwd(q["vid"]))
        except Exception:  # noqa: BLE001
            return ""

    def live_for(self, site: str) -> dict:
        """The live view's extras for `site`: the quiet mentions and the
        sensitivity of the tab listening there."""
        with self.lock:
            vids = {q["vid"] for q in self.qs.values() if q["site"] == site} | set(self.mentions)
            mentions = [m for v in vids if self.shown(v) for m in self.mentions.get(v, [])]
            level = next((self.sensitivity[v] for v in vids if v in self.sensitivity), "normal")
        mentions.sort(key=lambda m: m["t"])
        out = {"mentions": mentions[-3:], "sensitivity": level}
        try:
            from fused_render import browser_call_screen as cs

            reads = [r for v in vids if self.shown(v) for r in cs.recent(v) if r.get("kind") != "camera"]
            if reads:
                last = max(reads, key=lambda r: r["t"])
                out["screen"] = {"title": last["text"].split(" \u2014 ")[0][:120], "t": last["t"]}
        except Exception:  # noqa: BLE001
            pass
        return out

    def set_sensitivity(self, vid: str, level: str) -> bool:
        if level not in ("quiet", "normal", "everything") or not vid:
            return False
        with self.lock:
            self.sensitivity[vid] = level
        return True

    def _vids_on(self, site: str) -> list[str]:
        from fused_render import browser_listen

        with browser_listen._LOCK:
            return [v for (_o, v), sess in browser_listen._SESSIONS.items() if sess.site == site and not sess._closed]

    def set_site_sensitivity(self, site: str, level: str) -> bool:
        vids = self._vids_on(site) if site else []
        return bool(vids) and all(self.set_sensitivity(v, level) for v in vids)

    def ask_own(self, site: str, text: str, vid: str | None = None) -> dict:
        """"Ask as breakout": the person's typed question during a call goes
        to its own breakout (a quiet block, "You asked"), never the chat."""
        text = " ".join(str(text or "").split())[:300]
        if not text:
            return {"ok": False, "error": "Nothing to ask."}
        if vid is None:
            vids = self._vids_on(site) if site else []
            if not vids:
                return {"ok": False, "error": "No call is being listened to here."}
            vid = vids[0]
        try:
            from fused_render import browser_call_triage as tr

            srcs = tr.route(text)
        except Exception:  # noqa: BLE001
            srcs = ["web"]
        srcs = [s for s in srcs if s in SOURCE_LABELS] or ["web"]
        tri = {"restated": text, "best_source": srcs[0],
               "alternatives": [{"source": s, "label": SOURCE_LABELS[s][0]} for s in srcs[1:]]}
        # Typed follows the spoken rules: an instant fact the app can work out
        # is answered on the spot and nothing runs (D1802).
        mode = "instant" if _computed(text, "") else "lookup"
        if mode == "instant":
            tri.update(needs="instant_fact", best_source="instant", alternatives=[])
        qid = self.surface(vid, site, "You", tri, {"action": "show", "block": "question", "mode": mode,
                                                   "quiet": True}, heard=text)
        return {"ok": bool(qid), "id": qid} if qid else {"ok": False, "error": "Asked a moment ago."}

    def level(self, vid: str) -> str:
        with self.lock:
            return self.sensitivity.get(vid, "normal")

    def surfaced(self, vid: str) -> list[dict]:
        """What this call already showed (the triage reads it)."""
        with self.lock:
            out = []
            for q in self.record.get(vid, [])[-8:]:
                best = next((a for a in reversed(q["answers"]) if a["state"] == ANSWERED), None)
                out.append({"kind": q.get("kind", "question"), "text": q["question"],
                            "state": "answered" if best else ("dismissed" if q["dismissed"] else "open")})
            return out

    def asked_on(self, vid: str) -> list[dict]:
        """The questions of this call (the meeting notes list them), with the
        confidence label and the breakout's session."""
        with self.lock:
            out = []
            for q in self.record.get(vid, []):
                best = next((a for a in reversed(q["answers"]) if a["state"] == ANSWERED), None)
                last = q["answers"][-1]["state"] if q["answers"] else q["state"]
                out.append({"who": q["who"], "question": q["question"], "kind": q.get("kind", "question"),
                            "state": ANSWERED if best else last, "answer": best["text"] if best else "",
                            "label": DISPLAY.get(best.get("conf", ""), "") if best else "",
                            "session": q["session"] if q["session_ok"] else ""})
            return out

    def action_items(self, vid: str) -> list[dict]:
        """Tasks for me and my commitments this call (the notes' "Action items")."""
        with self.lock:
            out = []
            for it in self.items.get(vid, []):
                q = self.qs.get(it.get("qid") or "") or next(
                    (x for x in self.record.get(vid, []) if x["id"] == it.get("qid")), None)
                out.append({**it, "remind": bool(q and q.get("remind")), "chat": it.get("chat") or
                            (q or {}).get("task_chat", "")})
            return out

    def ended_summary(self, vid: str) -> dict:
        """The call-end line's counts: questions answered, things to do."""
        asked = self.asked_on(vid)
        items = self.action_items(vid)
        return {"answered": sum(1 for a in asked if a["state"] == ANSWERED),
                "breakouts": [{"session": a["session"], "file": os.path.join(breakouts_home(), safe_vid(vid))}
                              for a in asked if a["session"]],
                "todo": sum(1 for i in items if i.get("remind") or i.get("owner") == "me")}

    # -- the switch and the preferences
    def tab_off(self, vid: str) -> None:
        """The tab's listening ended: its runs stop and its questions go from
        the screen (the record keeps them for the notes and the call-end
        line, whose Open still opens their breakouts); its warm process
        stops."""
        with self.lock:
            mine = [q for q in self.qs.values() if q["vid"] == vid]
            for q in mine:
                self._cancel_q(q, note="Listening stopped")
                self.qs.pop(q["id"], None)
            self.launches.pop(vid, None)
        if self.warm is not None:
            self.warm.drop(vid)
        if mine:
            logger.info("call questions: %d block(s) removed (listening ended on %s)", len(mine), vid)

    def stop_runs(self) -> None:
        """"Answer questions on calls" went off: every run stops now, and no
        process waits warm."""
        with self.lock:
            for q in self.qs.values():
                self._cancel_q(q, note="Answers are off")
        if self.warm is not None:
            self.warm.drop_all()
        logger.info("call answers: runs stopped (preference off)")

    def purge(self) -> None:
        """A parent preference went off: every question, record, run, warm
        process and breakout session goes now."""
        with self.lock:
            for q in self.qs.values():
                self._cancel_q(q, note="Off")
            sessions = [q["session"] for rows in self.record.values() for q in rows] + \
                [q["session"] for q in self.qs.values()]
            n = len(self.qs)
            self.qs.clear()
            self.record.clear()
            self.mentions.clear()
            self.items.clear()
            self.screen_offers.clear()
            self.waiting = []
        if self.warm is not None:
            self.warm.drop_all()
        if n:
            logger.info("call questions: %d block(s) removed (a preference went off)", n)
        self._close_sessions(set(s for s in sessions if s))


DISPLAY = {"solid": "Solid", "likely": "Likely", "research": "Needs more research", "guess": "My guess"}


def _computed(text: str, heard: str) -> dict | None:
    """The app's own value for an instant fact (browser_call_compute), or None."""
    try:
        from fused_render import browser_call_compute as bcc

        return bcc.compute(text) or (bcc.compute(heard) if heard and heard != text else None)
    except Exception:  # noqa: BLE001
        return None


def _quick_label(grounded: bool, computed_by_app: bool) -> str:
    from fused_render import browser_call_confidence as cc

    return cc.quick_label(grounded, computed_by_app)


def _computed_source(ref: str) -> dict:
    from fused_render import browser_call_confidence as cc

    return cc.computed_source(ref)


def _prefixed(text: str, label: str) -> str:
    """Low confidence says so in its first words (reading aloud is safe)."""
    try:
        from fused_render import browser_call_confidence as cc

        return cc.with_prefix(text, label)
    except Exception:  # noqa: BLE001
        return text


def handoff_prompt(q: dict, task: str = "") -> str:
    """A question handed to the tab's chat when runs are off or capped."""
    head = f"From the call \u2014 {q.get('who') or 'Someone'} asked: \u201c{q.get('question') or ''}\u201d"
    return f"{head}\n{task or lp.GENERIC_PROMPT}. Keep it short: something I can say."


def public(q: dict, cwd: str = "") -> dict:
    """A question as the panel and the page get it."""
    return {"id": q["id"], "who": q["who"], "question": q["question"], "t": q["t"], "state": q["state"],
            "for_person": q["for_person"] is not False, "kind": q.get("kind", "question"),
            "mode": q.get("mode") or "", "quiet": bool(q.get("quiet")),
            "task": q.get("task") or None, "ambiguous": q.get("ambiguous") or "",
            "resolved": q.get("resolved") or "", "task_chat": q.get("task_chat") or "",
            "remind": bool(q.get("remind")),
            "approaches": [{"kind": a["kind"], "label": str(a["label"])[:80]} for a in q["approaches"]],
            "answers": [{"kind": a["kind"], "label": str(a.get("label") or "")[:120], "state": a["state"],
                         "text": a["text"], "note": a["note"], "status": a.get("status") or "",
                         "steps": list(a.get("steps") or [])[-6:], "conf": a.get("conf") or "",
                         "conf_why": a.get("conf_why") or "", "sources": list(a.get("sources") or [])[:6]}
                        for a in q["answers"]],
            "busy": any(a["state"] in RUNNING_STATES for a in q["answers"]),
            "breakout": ({"session": q["session"], "file": cwd} if q["session_ok"] and q["session"] and cwd
                         else None),
            "added": q["added"], "changed": q["changed"]}


_JOB: dict = {"job": None, "unsub": None}
_INSTALL_LOCK = threading.Lock()


def ensure() -> Answers:
    """The process's store, subscribed to `browser_listen` once."""
    from fused_render import browser_listen

    with _INSTALL_LOCK:
        if _JOB["job"] is None:
            job = Answers()
            _JOB["job"] = job
            _JOB["unsub"] = browser_listen.subscribe(job.on_event)
        return _JOB["job"]


def listening_on(site: str) -> bool:
    """Is a tab on `site` listening (the row then asks every second)?"""
    from fused_render import browser_listen

    with browser_listen._LOCK:
        vids = [v for (_o, v), sess in browser_listen._SESSIONS.items() if sess.site == site and not sess._closed]
    return bool(vids)


def current() -> Answers | None:
    return _JOB["job"]


def stop_breakout_chats() -> None:
    """The switch went off (D1815): a follow-up the person sent in a breakout's
    window is an ordinary chat run in the breakout's folder, and with the
    window gone nothing could stop it. Each one still open is stopped as its
    Stop button would, off the caller's thread."""
    try:
        folders = [e.path for e in os.scandir(breakouts_home()) if e.is_dir()]
    except OSError:
        return

    def go() -> None:
        from fused_render import project_queue

        agent = project_queue.agent_module()
        for folder in folders if agent is not None else ():
            if enabled():
                return   # back on: the windows are there again, with their Stop
            try:
                for run in agent._live_runs_in(folder):
                    agent._cancel(run["run_id"])
            except Exception:  # noqa: BLE001 — the others still stop
                logger.debug("call answers: a breakout run did not stop", exc_info=True)

    if folders:
        threading.Thread(target=go, name="call-breakouts-stop", daemon=True).start()


def stop_if_disabled() -> bool:
    """A preference written off (`put_prefs`), or the listen watchdog: a
    parent off drops everything; "Answer questions on calls" off stops the
    runs."""
    job = _JOB["job"]
    if job is None:
        return False
    if not job.shown_on():
        job.purge()
        return True
    if not job.on():
        job.stop_runs()
        return True
    return False
