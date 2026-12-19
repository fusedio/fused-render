"""The home's history: a git repository only the app commits to.

Commits: after every clean chat turn that changed files (`after_turn`, from `agent._poll` through `turn_ended`),
"Chat: <first words>" (inbox/ left out); a learning run's "Update" with its answer as the body (`land`); a hand edit
of memory or skills, "You edited memory", committed the next time the app looks (`commit_edits`: before an expert
session starts and when Changes is listed).
A place (places.py) lives in the home's `places/`: a clean turn of its chat is "Chat in <folder>: <first words>",
its learning run's landing "Folder memory: <folder>" with the run's answer as the body (place_learn.py).
"Changes" is the log of memory.md, the skills and each place's memory.md. Before any commit the app rewrites `.claude/settings.json` and
drops repository config a session could have planted (`_sanitize_repo`), so no git command of the app runs a command
a session configured. Without git every function is a no-op.

A learning run never edits the home: it works in a second working tree of the repository (`branch`), and its one
commit is replayed onto whatever the home holds by then (`land`), so the main chat, breakouts and hand edits go on
while it runs. A run that fails is its folder deleted (`drop`).
"""
from __future__ import annotations

import logging
import os
import re
import shutil
import subprocess
import tempfile
import threading
from typing import Sequence

from fused_render.experts import chat, notes
from fused_render.experts import home as hm

logger = logging.getLogger(__name__)

#: Identity for app commits when the user has none configured (env only fills it in, never overrides theirs).
_IDENT = ("Fused experts", "experts@fused.invalid")
KNOWLEDGE = ("memory.md", ".claude/skills")
#: Each place's memory (places.py), as a git pathspec and as a test on a committed path.
PLACE_MEMORY = ":(glob)places/*/memory.md"
_PLACE_MEMORY = re.compile(r"places/[^/]+/memory\.md")
#: A place's learning run's commit, "Folder memory: <folder>": listed among the changes like an "Update".
FOLDER_MEMORY = "Folder memory: "
#: One fact per line: when a learning run and the home both changed the same place, both sides' lines are kept.
UNION = ("memory.md", "memory-archive.md")
_LOCKS: dict[str, threading.Lock] = {}
_LOCKS_GUARD = threading.Lock()


def available() -> bool:
    return shutil.which("git") is not None


def _lock(home: str) -> threading.Lock:
    with _LOCKS_GUARD:
        return _LOCKS.setdefault(os.path.realpath(home), threading.Lock())


def _git(home: str, *args: str, check: bool = False) -> subprocess.CompletedProcess:
    env = dict(os.environ)
    env.setdefault("GIT_AUTHOR_NAME", _IDENT[0])
    env.setdefault("GIT_AUTHOR_EMAIL", _IDENT[1])
    env.setdefault("GIT_COMMITTER_NAME", env["GIT_AUTHOR_NAME"])
    env.setdefault("GIT_COMMITTER_EMAIL", env["GIT_AUTHOR_EMAIL"])
    # No hooks, signing or pager: the user's global config must not make an app commit hang. An absolute git, `-C`
    # and close_fds=False keep CPython on posix_spawn (a fork with libproj resident dies; test_git_posix_spawn.py).
    return subprocess.run([shutil.which("git") or "git", "-C", home, "-c", "core.hooksPath=/dev/null",
                           "-c", "commit.gpgsign=false", "-c", "core.pager=cat", "-c", "core.quotepath=false",
                           "-c", "core.fsmonitor=false", *args],
                          env=env, capture_output=True, text=True, encoding="utf-8", errors="replace",
                          timeout=30, check=check, close_fds=False)


def init(home: str) -> None:
    if not available():
        return
    try:
        _git(home, "init", "-q", check=True)
    except (OSError, subprocess.SubprocessError):
        logger.warning("experts: git init failed in %s", home, exc_info=True)
        return
    commit(home, "Created")


#: `core.*` keys `git init` writes (any platform); any other key in the home's `.git/config` was not the app's.
_CORE_KEYS = ("repositoryformatversion", "filemode", "bare", "logallrefupdates", "ignorecase", "precomposeunicode",
              "symlinks")


def _sanitize_repo(home: str) -> None:
    """Drop repository config a session could have planted (a clean filter, an fsmonitor, an external diff all run
    commands inside the app's own git calls): `.git/config` keeps only the `core` keys git init writes, and
    `.git/info/attributes` goes. Reading a config file with `git config --file` runs nothing."""
    cfg = os.path.join(home, ".git", "config")
    res = _git(home, "config", "--file", cfg, "--list")
    keep, other = [], res.returncode != 0
    for ln in res.stdout.splitlines():
        key, _, val = ln.partition("=")
        sect, _, name = key.partition(".")
        if sect == "core" and name in _CORE_KEYS:
            keep.append((name, val))
        else:
            other = True
    if other:
        with open(cfg, "w", encoding="utf-8") as fh:
            fh.write("[core]\n" + "".join(f"\t{k} = {v}\n" for k, v in keep or [("bare", "false")]))
    attrs = os.path.join(home, ".git", "info", "attributes")
    if os.path.lexists(attrs):
        os.remove(attrs)


def _ready(home: str) -> bool:
    """Whether the app may run git in the home: it is a repository of its own (never an enclosing one's work
    tree), with its config cleaned first. For the calls outside `commit` that can run a configured command (a
    checkout's smudge filter, a status's clean filter)."""
    if not available() or not os.path.isdir(os.path.join(home, ".git")):
        return False
    with _lock(home):
        _sanitize_repo(home)
    return True


def commit(home: str, message: str, only: Sequence[str] = (".",)) -> None:
    """Commit what changed in the home under `only` (paths relative to it). Never raises."""
    if not available() or not os.path.isdir(os.path.join(home, ".git")):
        return
    try:
        with _lock(home):
            hm.ensure_settings(home)
            _sanitize_repo(home)
            _git(home, "add", "-A", "--", *only, check=True)
            if _git(home, "diff", "--cached", "--quiet").returncode:
                _git(home, "commit", "-q", "-m", message, check=True)
    except (OSError, subprocess.SubprocessError):
        logger.warning("experts: commit failed in %s", home, exc_info=True)


def commit_edits(home: str) -> None:
    """Commit what changed in memory or skills since the last commit, unless a session is open in the home (a turn
    that just ended is committed by its run's next poll, `after_turn`; an idle session ends about 30 s after its
    turn). A change no newer than the main chat's transcript is that chat's turn, which no page polled: it gets the
    turn's label. A newer one is the user's hand edit."""
    from fused_render.claude_agent import agent_module

    if next(agent_module()._live_runs_in(home, idle=True), None) is not None or not _ready(home):
        return
    dirty = _git(home, "status", "--porcelain", "-z", "--untracked-files=all", "--", *KNOWLEDGE).stdout.split("\0")
    edited = max((os.path.getmtime(os.path.join(home, ln[3:])) for ln in dirty
                  if ln[3:] and os.path.exists(os.path.join(home, ln[3:]))), default=0.0)
    main = chat.load(home)["main"]
    try:
        by_chat = bool(main) and edited and os.path.getmtime(chat.transcript(home, main)) >= edited
    except OSError:
        by_chat = False
    if by_chat:
        after_turn(home, main)
    # The archive too (when the home has one): left uncommitted it would hold a learning run's landing back.
    archive = ("memory-archive.md",) if os.path.exists(os.path.join(home, "memory-archive.md")) else ()
    commit(home, "You edited memory", (*KNOWLEDGE, *archive))


def _tree_git(home: str, tree: str, *args: str, check: bool = False) -> subprocess.CompletedProcess:
    """Git in a learning run's working tree, naming its git dir inside the home's repository: the tree's own `.git`
    pointer is a file the run could have rewritten."""
    return _git(tree, "--git-dir", os.path.join(home, ".git", "worktrees", os.path.basename(tree)),
                "--work-tree", tree, *args, check=check)


def branch(home: str, tree: str) -> str:
    """Where a learning run works: a second working tree of the home at `tree`, on the last commit (detached). The
    home itself when it has no repository. OSError when the tree could not be made."""
    if not _ready(home):
        return home
    with _lock(home):
        _drop(home, tree)
        os.makedirs(os.path.dirname(tree), exist_ok=True)
        res = _git(home, "worktree", "add", "--detach", tree, "HEAD")
    if res.returncode:
        raise OSError(res.stderr.strip() or "git worktree add failed")
    return tree


def _drop(home: str, tree: str) -> None:
    if os.path.realpath(tree) == os.path.realpath(home):
        return
    shutil.rmtree(tree, ignore_errors=True)
    _git(home, "worktree", "prune")


def drop(home: str, tree: str) -> None:
    """Remove a learning run's working tree (never the home). Never raises."""
    try:
        if _ready(home):
            with _lock(home):
                _drop(home, tree)
        elif os.path.realpath(tree) != os.path.realpath(home):
            shutil.rmtree(tree, ignore_errors=True)
    except (OSError, subprocess.SubprocessError):
        logger.warning("experts: could not remove %s", tree, exc_info=True)


def _archive(folder: str, files: Sequence[str]) -> None:
    os.makedirs(os.path.join(folder, "inbox-archive"), exist_ok=True)
    for name in files:  # kept, not deleted: nothing reads them
        try:
            os.replace(os.path.join(folder, "inbox", name), os.path.join(folder, "inbox-archive", name))
        except OSError:
            pass


def _replay(home: str, tree: str, head: str) -> bool:
    """Move the tree's commit onto `head`. Where both changed the same place of a `UNION` file the lines of both are
    kept; any other conflict fails and leaves the tree as it was."""
    if not _tree_git(home, tree, "rebase", head).returncode:
        return True
    bad = [p for p in _tree_git(home, tree, "diff", "--name-only", "--diff-filter=U").stdout.splitlines() if p]
    ok = bool(bad) and all(p in UNION for p in bad)
    with tempfile.TemporaryDirectory() as tmp:
        for path in bad if ok else ():
            sides = []
            for stage in (2, 1, 3):  # the home's, the common start, the run's
                res = _tree_git(home, tree, "show", f":{stage}:{path}")
                ok = ok and not res.returncode
                sides.append(os.path.join(tmp, str(stage)))
                with open(sides[-1], "w", encoding="utf-8", newline="") as fh:
                    fh.write(res.stdout)
            res = _git(tmp, "merge-file", "--union", "-p", *sides)
            if not ok or res.returncode:
                ok = False
                break
            with open(os.path.join(tree, path), "w", encoding="utf-8", newline="") as fh:
                fh.write(res.stdout)
            _tree_git(home, tree, "add", "--", path)
    if ok and not _tree_git(home, tree, "-c", "core.editor=true", "rebase", "--continue").returncode:
        return True
    _tree_git(home, tree, "rebase", "--abort")
    return False


def land(home: str, tree: str, files: Sequence[str], message: str) -> str:
    """A clean learning run's result into the home: in its tree the inbox `files` it was given move to
    `inbox-archive/` and everything is committed as `message`; that commit is replayed onto the home's last commit
    and the home moves forward to it. "landed"; "busy" when the home holds an uncommitted change to a file the run
    changed (an open turn: try again after it); "conflict" when the two cannot be put together. Safe to call again."""
    if os.path.realpath(tree) == os.path.realpath(home):  # no repository: the run worked in the home
        _archive(home, files)
        commit(home, message)
        return "landed"
    if not _ready(home):
        return "conflict"
    try:
        with _lock(home):
            gitdir = os.path.join(home, ".git", "worktrees", os.path.basename(tree))
            if hm.read_text(os.path.join(gitdir, "commondir"), "").strip() != "../..":
                return "conflict"
            _archive(tree, files)
            hm.ensure_settings(tree)
            _tree_git(home, tree, "add", "-A", "--", ".", check=True)
            if _tree_git(home, tree, "diff", "--cached", "--quiet").returncode:
                _tree_git(home, tree, "commit", "-q", "-m", message, check=True)
            head = _git(home, "rev-parse", "HEAD", check=True).stdout.strip()
            if not _replay(home, tree, head):
                return "conflict"
            sha = _tree_git(home, tree, "rev-parse", "HEAD", check=True).stdout.strip()
            return "busy" if _git(home, "merge", "--ff-only", sha).returncode else "landed"
    except (OSError, subprocess.SubprocessError):
        logger.warning("experts: landing %s failed", tree, exc_info=True)
        return "conflict"


def turn_ended(target: str, session_id: str) -> bool:
    """`agent._poll`'s one call after a clean turn of any session. A turn in a home is committed
    here (True: the agent commits nothing); a learning run's is only marked, for its watcher to land
    (`update.ended`). A conversation that involves an expert (a task recorded by its tool call, a breakout, the
    main chat; never a learning run) gets its inbox pointer back if a run removed it."""
    from fused_render.experts import paths, place_learn, places, store, update

    digest = paths.place_of_digest(target)
    if digest is not None:  # a place's learning run: marked, for its own thread to land
        place_learn.ended(digest[0], digest[1], session_id)
        return True
    if paths.place_of_path(target) is not None:  # a place's chat: noted for that folder's next learning run
        spec, place = places.of_path(target)
        if place is not None:
            place_learn.note(spec, place, session_id, place.home, "chat")
            place_turn(spec, place, session_id)
        return True
    tree = paths.spec_of_learn(target)
    spec = store.get(paths.spec_of_path(target) or tree or "")
    if spec is None:
        for s in store.all():
            if session_id in chat.load(s.home)["sources"]:
                update.point(s, session_id, target, "task")
            if s.places:  # a task in a folder the expert lives in: noted for that folder's next learning run
                try:
                    folder = places.root_of(s, target)
                    place = places.for_dir(s, folder) if folder else None
                    if place is not None:
                        place_learn.note(s, place, session_id, target, "task")
                except Exception:  # noqa: BLE001 — found again by the listing (place_learn.discover)
                    logger.debug("experts: a task's turn was not noted for %s", s.name, exc_info=True)
        return False
    if update.ended(spec.home, session_id) or tree:
        return True
    st = chat.load(spec.home)
    update.point(spec, session_id, spec.home, "chat" if session_id == st["main"] else "breakout")
    after_turn(spec.home, session_id)
    return True


def keep_unread(repo: str, rel: str, handled: str) -> list[str]:
    """Put back the memory lines a chat turn dropped without ever naming them; answers the lines put back.

    A chat that rewrites `rel` (a memory.md of the repository `repo`) from what it remembers drops the lines it
    never read: a learning run's, the user's own from the pane. So a fact line of the last commit that is gone
    now stays gone only when the conversation NAMED it: its words are in something the session passed to a tool or
    got back from one (`handled`, transcripts.handled): the Edit that took it out, the command that rewrote it, the
    file as it read it. Any other is appended again as it was. A deliberate "forget this" is an Edit on that line,
    which names it (home.PLACE_CHARTER says so)."""
    from fused_render.experts import place_learn
    if not available():
        return []
    try:
        got = _git(repo, "show", f"HEAD:{rel}")
    except (OSError, subprocess.SubprocessError):
        return []
    if got.returncode != 0:  # not committed yet: nothing to compare with
        return []

    def said(line: str) -> str:
        m = hm.FACT.match(line)
        return " ".join(m.group(2).lower().split()) if m else ""

    path = os.path.join(repo, rel)
    with place_learn.MEMORY_LOCK:
        now = hm.read_text(path)
        have = {said(ln) for ln in hm.fact_lines(now)}
        back = [ln for ln in hm.fact_lines(got.stdout) if said(ln) and said(ln) not in have and said(ln) not in handled]
        if back:
            hm.write_text(path, now + ("" if now.endswith("\n") or not now else "\n") + "\n".join(back) + "\n")
            logger.info("experts: put %d memory line(s) back in %s that a chat dropped unread", len(back), path)
    return back


def place_turn(spec, place, session_id: str) -> None:
    """A clean turn of a place's chat ended: commit what it changed in its own folder, and in the expert's memory
    and skills, as "Chat in <folder>: <first words of the prompt>". First, the memory lines it dropped without
    having read them are put back (`keep_unread`), in the folder's memory and in the expert's own."""
    from fused_render.experts import transcripts
    try:
        handled = transcripts.handled(chat.transcript(place.home, session_id))
        for rel in (os.path.join(os.path.relpath(place.home, spec.home), "memory.md"), "memory.md"):
            keep_unread(spec.home, rel, handled)
    except Exception:  # noqa: BLE001 — the turn is committed either way
        logger.warning("experts: could not check %s's memory after its chat turn", place.name, exc_info=True)
    msgs, _ = chat.messages(chat.transcript(place.home, session_id))
    users = [m for m in msgs if m["role"] == "user"]
    only = [os.path.relpath(place.home, spec.home),
            *(p for p in (*KNOWLEDGE, "memory-archive.md") if os.path.exists(os.path.join(spec.home, p)))]
    commit(spec.home, f"Chat in {place.name}: " + (chat.words(users[-1]["text"]) if users else "memory"), only)


def merge_lines(current: str, base: str, new: str) -> str | None:
    """`new` (a rewrite of `base`) put together with `current` (what the file holds now, when someone else changed
    it meanwhile): both sides' lines are kept (`git merge-file --union`; one fact per line). None when it cannot
    be done."""
    if not available():
        return None
    with tempfile.TemporaryDirectory() as tmp:
        names = []
        for name, text in (("current", current), ("base", base), ("new", new)):
            names.append(os.path.join(tmp, name))
            with open(names[-1], "w", encoding="utf-8", newline="\n") as fh:
                # One fact per line: a side whose last line has no newline would otherwise differ from the same
                # line on the other side, and the union would keep both.
                fh.write(text if text.endswith("\n") or not text else text + "\n")
        try:
            res = _git(tmp, "merge-file", "--union", "-p", *names)
        except (OSError, subprocess.SubprocessError):
            return None
        return res.stdout if 0 <= res.returncode < 127 else None


def after_turn(home: str, session_id: str) -> None:
    """A clean turn of a chat or breakout in the home ended: commit "Chat: <first words of the prompt>"."""
    msgs, _ = chat.messages(chat.transcript(home, session_id))
    users = [m for m in msgs if m["role"] == "user"]
    if users:
        # inbox/ is left for the run's "Notes waiting" commit; each place's folder for its own chat
        # (`place_turn`). Only folders that ARE places: an expert that lives nowhere may keep files under places/.
        from fused_render.experts import paths

        base = os.path.join(home, paths.PLACES)
        try:
            mine = sorted(n for n in os.listdir(base) if os.path.isfile(os.path.join(base, n, paths.PLACE_MANIFEST)))
        except OSError:
            mine = []
        commit(home, "Chat: " + chat.words(users[-1]["text"]),
               (".", ":(exclude)inbox", *(f":(exclude){paths.PLACES}/{n}" for n in mine)))


#: A memory line, `- [count · date] fact` (the count part optional): group 1 the count, group 2 the fact.
FACT = hm.FACT
#: How long a run's summary (`said`) may be.
SAID_MAX = 400


def plain(text: str, cap: int = SAID_MAX) -> str:
    """A reply's first paragraph as plain text: Markdown emphasis, code ticks and a list bullet dropped."""
    para = next((p for p in re.split(r"\n\s*\n", (text or "").strip()) if p.strip()), "")
    para = re.sub(r"^\s*(?:[-*]|\d+\.)\s+", "", para, flags=re.M)
    para = " ".join(re.sub(r"\*\*|__|`|^#+\s*", "", para, flags=re.M).split())
    return para if len(para) <= cap else para[: cap - 1].rstrip() + "…"


def facts(patch: str) -> list[dict]:
    """A memory.md patch's facts, `[{kind, text, n}]`: "confirmed" for a fact whose line changed but whose words
    did not (its count raised or date moved), "added" and "removed" for the rest; `n` the count it now has."""
    plus, minus = {}, {}
    for ln in patch.splitlines():
        if ln[:1] not in "+-" or ln.startswith(("+++", "---")):
            continue
        m = FACT.match(ln[1:])
        if m:
            (plus if ln[0] == "+" else minus)[m.group(2)] = (int(m.group(1) or 1), ln[1:].strip())
    # A line only moved (the same on both sides) is no change.
    return ([{"kind": "confirmed" if t in minus else "added", "text": t, "n": n} for t, (n, raw) in plus.items()
             if minus.get(t, (0, ""))[1] != raw]
            + [{"kind": "removed", "text": t, "n": n} for t, (n, _) in minus.items() if t not in plus])


def _tally(items: list[dict]) -> dict:
    return {k: sum(f["kind"] == k for f in items) for k in ("added", "confirmed", "removed")}


def _run(subject: str) -> bool:
    """A learning run's commit: the expert's own ("Update") or a place's ("Folder memory: <folder>")."""
    return subject == "Update" or subject.startswith(FOLDER_MEMORY)


def changes(home: str) -> list[dict]:
    """`[{sha, at, label, read, changed, facts, said}]`, newest first: every learning run ("Update"; `read` counts
    the inbox entries it moved to the archive) and every other commit that changed memory or skills, the first
    commit excepted. `facts` tallies its memory lines (`facts()`), `said` is a run's reply in brief (`plain`)."""
    if not available() or not os.path.isdir(os.path.join(home, ".git")):
        return []
    rows = []
    log = _git(home, "log", "--no-renames", "--format=%x1e%H%x1f%ct%x1f%P%x1f%s", "--name-status").stdout
    patches = {}
    for block in _git(home, "log", "-p", "-U0", "--no-color", "--no-ext-diff", "--no-textconv", "--format=%x1e%H", "--",
                      "memory.md", PLACE_MEMORY).stdout.split("\x1e")[1:]:
        sha, _, patch = block.partition("\n")
        patches[sha.strip()] = patch
    bodies = {}
    for block in _git(home, "log", "--format=%x1e%H%x1f%s%x1f%b").stdout.split("\x1e")[1:]:
        sha, subject, body = (block.split("\x1f", 2) + ["", ""])[:3]
        if _run(subject):
            bodies[sha] = body
    for block in log.split("\x1e")[1:]:
        head, _, files = block.partition("\n")
        sha, at, parents, subject = head.split("\x1f")
        names = [ln.split("\t") for ln in files.splitlines() if "\t" in ln]
        # A place's memory counts once it holds something: moving into a folder adds it empty, leaving removes it.
        changed = any(p.startswith(KNOWLEDGE) or (st == "M" and _PLACE_MEMORY.fullmatch(p))
                      for st, *ps in names for p in ps)
        if parents and (changed or _run(subject)):
            rows.append({"sha": sha, "at": float(at), "label": subject, "changed": changed,
                         "read": sum(st == "D" and ps[0].startswith("inbox/") for st, *ps in names),
                         "facts": _tally(facts(patches.get(sha, ""))), "said": plain(bodies.get(sha, ""))})
    return rows


def change_facts(home: str, sha: str) -> dict:
    """What one commit did to the knowledge: `{facts: [{kind, text, n}], skills: [name]}`."""
    patch = _git(home, "show", "-U0", "--format=", "--no-color", "--no-ext-diff", "--no-textconv", sha, "--", "memory.md",
                 PLACE_MEMORY).stdout
    paths = _git(home, "show", "--format=", "--name-only", "--no-renames", sha, "--", ".claude/skills").stdout.split()
    skills = sorted({p.split("/")[2] for p in paths if p.count("/") >= 3})
    return {"facts": facts(patch), "skills": skills}


def learned(home: str, sha: str) -> dict:
    """For a learning run's commit, `{reply, read: [{kind, title}]}`: its reply (the commit body) and the inbox
    entries it removed, titled from their first line in the parent commit. `{}` for any other commit."""
    subject, _, reply = _git(home, "show", "-s", "--format=%s%x1f%b", sha).stdout.partition("\x1f")
    if subject.startswith(FOLDER_MEMORY):  # a place's run read conversations, never the inbox
        return {"reply": reply.strip(), "read": []}
    if subject != "Update":
        return {}
    gone = _git(home, "show", "--no-renames", "--format=", "--name-only", "--diff-filter=D", sha, "--",
                "inbox").stdout.split()
    return {"reply": reply.strip(), "read": [notes.parse(_git(home, "show", f"{sha}^:{n}").stdout) for n in gone]}


def diff(home: str, sha: str) -> str | None:
    """That commit's hunks over memory and skills (no file headers), or None for anything that is not one of the
    home's commits."""
    if not re.fullmatch(r"[0-9a-f]{7,40}", sha or "") or not _ready(home):
        return None
    res = _git(home, "show", "--format=", "--no-color", "--no-ext-diff", "--no-textconv", sha, "--", *KNOWLEDGE,
               PLACE_MEMORY)
    if res.returncode:
        return None
    out, hunk = [], False
    for ln in res.stdout.splitlines(keepends=True):
        hunk = ln.startswith("@@") or (hunk and not ln.startswith("diff --git"))
        if hunk:
            out.append(ln)
    return "".join(out)
