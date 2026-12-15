"""Where an expert lives: its `places` patterns, and its place in each folder that matches (D1689).

An expert's manifest lists patterns (`store.Expert.places`); in every folder one of them matches, the expert has a
**place**: one ongoing chat and a memory of that folder, kept inside the expert's home, never in the folder:

    <home>/places/<slug(name)>-<pid>/
      place.json            {id, dir, name, created}
      CLAUDE.md             the place's charter (home.PLACE_CHARTER), rewritten at each launch; ends `@memory.md`
      memory.md             what it knows about THIS folder, one fact per line (home.MEMORY_RULES)
      .claude/settings.json home.SETTINGS_TEXT
      .expert/state.json    app state, not in git: {main, folded, sources, tasks, task_notes, last_digest, run}

A pattern is one of three forms (`matches`):

    has:<name>   a folder that directly holds a file or folder called <name>
    re:<regex>   `re.fullmatch` on the folder's absolute path, `/` separators
    <glob>       a glob on the absolute path: `~` expanded, `*` within one segment, `**` any number of segments,
                 `?` one character; one that does not start with `/` or `~` matches trailing segments

A place is known by its folder's path. `place.json` sits in a folder the place's own session can write, so the
folder it names is never trusted as read: `checked_dir` answers it only while the expert still lives exactly there
(`root_of`), and everything that grants a read, refuses an edit or starts a task asks `checked_dir`.
"""
from __future__ import annotations

import dataclasses
import functools
import hashlib
import logging
import os
import re
import shutil
import threading
import time

from fused_render.experts import chat, history, paths, store
from fused_render.experts import home as hm

logger = logging.getLogger(__name__)

PATTERNS_MAX = 20
PATTERN_MAX = 300
#: How far up `root_of` walks from a path.
WALK_MAX = 40
#: What a task in the folder is handed of the place's memory (`task_context`): the newest lines win.
BRIEF_CAP = 4000
_FLAGS = re.IGNORECASE if os.name == "nt" else 0
#: A `re:` pattern with a repeated group that itself repeats (`(a+)+`, `(.*)*`): matching one can take minutes on
#: a short path, and patterns are matched at every task start. Refused when saved, never matched when stored.
_NESTED = re.compile(r"\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)\s*(?:[+*]|\{\d+,)")
#: How many `**` parts a glob may hold (each one multiplies the matching work).
STARS_MAX = 3
#: Paths longer than this match nothing.
PATH_MAX = 1024


# ----------------------------------------------------------------- patterns ---
def clean(patterns) -> list[str]:
    """The patterns a create or an update may store: each stripped, empties dropped. `store.Invalid` (a plain
    sentence) for anything the user must fix."""
    if patterns is None:
        return []
    if not isinstance(patterns, (list, tuple)) or not all(isinstance(p, str) for p in patterns):
        raise store.Invalid("'places' is a list of patterns, one per folder rule")
    out = [p.strip() for p in patterns if p.strip()]
    if len(out) > PATTERNS_MAX:
        raise store.Invalid(f"An expert lives by at most {PATTERNS_MAX} patterns")
    for p in out:
        if len(p) > PATTERN_MAX:
            raise store.Invalid(f"A pattern is at most {PATTERN_MAX} characters")
        if p.startswith("has:"):
            if not _has_name(p):
                raise store.Invalid(f"{p!r}: after has: comes one file or folder name, without a slash")
        elif p.startswith("re:"):
            try:
                re.compile(p[3:])
            except re.error as e:
                raise store.Invalid(f"{p!r} is not a regular expression: {e}") from e
            if not p[3:]:
                raise store.Invalid("re: needs a regular expression after it")
            if _NESTED.search(p[3:]):
                raise store.Invalid(f"{p!r} repeats a group that itself repeats, which can take forever to match; "
                                    "write it without the nested + or *")
        elif p.replace("\\", "/").split("/").count("**") > STARS_MAX:
            raise store.Invalid(f"A pattern has at most {STARS_MAX} ** parts")
    return out


def stored(value) -> list[str]:
    """A manifest's `places` as read from disk: what `clean` would keep, a bad entry dropped instead of refused."""
    out = []
    for p in value if isinstance(value, list) else ():
        if isinstance(p, str) and p.strip() and len(p.strip()) <= PATTERN_MAX:
            try:
                out.extend(clean([p]))
            except store.Invalid:
                pass
    return out[:PATTERNS_MAX]


_APPROVE_LOCK = threading.Lock()


def _approved_path() -> str:
    return os.path.join(paths.state_root(), "lives.json")


def approved(spec_id: str) -> list[str]:
    """The patterns the USER gave expert `spec_id` (`approve`): the only ones that count. The manifest's copy is
    for reading: `expert.json` sits in the home, where the expert's own sessions write, and a pattern grants a
    card-free read and card-free task starts."""
    d = hm.read_json(_approved_path(), {})
    return stored(d.get(spec_id)) if isinstance(d, dict) else []


def approve(spec_id: str, patterns: list[str]) -> None:
    """Record the patterns a create or an update through the app saved for `spec_id` (store.py)."""
    with _APPROVE_LOCK:
        d = hm.read_json(_approved_path(), {})
        d = d if isinstance(d, dict) else {}
        if patterns:
            d[spec_id] = list(patterns)
        else:
            d.pop(spec_id, None)
        os.makedirs(paths.state_root(), exist_ok=True)
        hm.write_json(_approved_path(), d)


def _has_name(pattern: str) -> str:
    name = pattern[4:].strip()
    return "" if not name or name in (".", "..") or "/" in name or "\\" in name else name


def _slashed(path: str) -> str:
    return path.replace(os.sep, "/")


@functools.lru_cache(maxsize=256)
def _glob(pattern: str, home: str) -> re.Pattern | None:
    """A glob as a regex over a `/`-separated absolute path. `home` only keys the cache (`~` is the user's)."""
    p = _slashed(os.path.expanduser(pattern))
    if not (p.startswith("/") or os.path.isabs(p)):
        p = "**/" + p  # trailing segments
    segs = [s for i, s in enumerate(p.split("/")) if s or i == 0]
    rx = ""
    for i, seg in enumerate(segs):
        if seg == "**":
            if i and segs[i - 1] == "**":
                continue  # `**/**` is `**`
            rx += ".*" if i == 0 else "(?:/[^/]+)*"
            continue
        body = "".join("[^/]*" if ch == "*" else "[^/]" if ch == "?" else re.escape(ch) for ch in seg)
        rx += body if i == 0 else "/" + body
    try:
        return re.compile(rx, _FLAGS)
    except re.error:
        return None


@functools.lru_cache(maxsize=256)
def _regex(source: str) -> re.Pattern | None:
    try:
        return re.compile(source, _FLAGS)
    except re.error:
        return None


def matches(pattern: str, folder: str) -> bool:
    """Whether one pattern matches `folder` (an absolute, normalised path). Never raises: a pattern that cannot be
    read matches nothing."""
    try:
        if len(folder) > PATH_MAX:
            return False
        if pattern.startswith("has:"):
            name = _has_name(pattern)
            return bool(name) and os.path.lexists(os.path.join(folder, name))
        if pattern.startswith("re:"):
            rx = _regex(pattern[3:])
            return bool(pattern[3:]) and rx is not None and rx.fullmatch(_slashed(folder)) is not None
        rx = _glob(pattern, os.path.expanduser("~"))
        return rx is not None and rx.fullmatch(_slashed(folder)) is not None
    except Exception:  # noqa: BLE001 — a pattern must never fail a task start or a listing
        return False


def _norm(path: str) -> str:
    return os.path.normpath(os.path.abspath(os.path.expanduser(str(path or ""))))


def _inside(path: str, base: str) -> bool:
    base = os.path.normpath(base)
    return path == base or path.startswith(base.rstrip(os.sep) + os.sep)


def _never(folder: str) -> bool:
    """Folders nobody lives in: the filesystem root; the user's home directory and anything above it; the experts
    root, the app's state dir and `~/.claude`, anything inside one of them and anything that holds one (a place's
    folder is granted for reading, and its own memory must stay writable); and a folder that does not exist."""
    from fused_render.shell import storage

    user = os.path.expanduser("~")
    guarded = [paths.root(), storage.home_dir(), os.path.join(user, ".claude")]
    for f in {folder, os.path.realpath(folder)}:
        if os.path.dirname(f) == f:
            return True
        for g in (user, *guarded):
            if any(_inside(x, f) for x in {os.path.normpath(g), os.path.realpath(g)}):  # `f` is it, or holds it
                return True
        for g in guarded:
            if any(_inside(f, x) for x in {os.path.normpath(g), os.path.realpath(g)}):
                return True
    return not os.path.isdir(folder)


def root_of(expert: store.Expert, path: str) -> str | None:
    """The folder `expert` lives in at `path` (a file or a folder): the first of the folder and its ancestors that
    one of its patterns matches, else None. Never raises."""
    try:
        if not expert.places or not path:
            return None
        p = _norm(path)
        if not os.path.isdir(p):
            p = os.path.dirname(p)
        for _ in range(WALK_MAX):
            if not _never(p) and any(matches(pat, p) for pat in expert.places):
                return p
            parent = os.path.dirname(p)
            if parent == p:
                return None
            p = parent
    except Exception:  # noqa: BLE001 — cannot tell: nobody lives there
        logger.debug("experts: root_of failed for %s", path, exc_info=True)
    return None


def living(path: str) -> list[tuple[store.Expert, str]]:
    """`[(expert, folder)]`: every expert that lives at `path`, with the folder it lives in there. Never raises."""
    out = []
    try:
        for s in store.all():
            folder = root_of(s, path) if s.places else None
            if folder:
                out.append((s, folder))
    except Exception:  # noqa: BLE001
        logger.debug("experts: living failed for %s", path, exc_info=True)
    return out


# ------------------------------------------------------------------- places ---
@dataclasses.dataclass
class Place:
    id: str
    expert: str   # the expert's id
    home: str     # the place's own folder inside the expert's home: its chat's target
    dir: str      # the folder it is about, as recorded (`checked_dir` before it is used for anything)
    name: str
    created: float = 0.0

    @property
    def key(self) -> str:
        return f"{self.expert}:place.{self.id}"

    def manifest(self) -> dict:
        return {"id": self.id, "dir": self.dir, "name": self.name, "created": self.created}


def pid_of(folder: str) -> str:
    """A place's id: eight hex of its folder's normalised path. A place IS its folder, and its manifest sits where
    its own session can write: a manifest whose `dir` was rewritten no longer hashes to its id (`_load`), so one
    place can never be pointed at another folder."""
    return hashlib.sha1(_norm(folder).encode("utf-8", "surrogatepass")).hexdigest()[:8]


def _load(expert: store.Expert, folder: str) -> Place | None:
    d = hm.read_json(os.path.join(folder, paths.PLACE_MANIFEST), None)
    if not isinstance(d, dict) or not isinstance(d.get("id"), str) or not paths.ID.fullmatch(d["id"]) \
            or not isinstance(d.get("dir"), str) or not d["dir"]:
        return None
    # The id is the one the app named the folder by: a manifest rewritten to another place's id is not a place.
    if not os.path.basename(folder).endswith("-" + d["id"]):
        return None
    try:
        created = float(d.get("created") or 0)
    except (TypeError, ValueError):
        created = 0.0
    folder_dir = _norm(d["dir"])
    if pid_of(folder_dir) != d["id"]:
        return None
    return Place(id=d["id"], expert=expert.id, home=folder, dir=folder_dir,
                 name=os.path.basename(folder_dir) or folder_dir, created=created)


def of(expert: store.Expert) -> list[Place]:
    """Every place of `expert`, by folder name."""
    base = os.path.join(expert.home, paths.PLACES)
    try:
        names = sorted(n for n in os.listdir(base) if not n.startswith("."))
    except OSError:
        return []
    return [p for p in (_load(expert, os.path.join(base, n)) for n in names) if p]


def get(expert: store.Expert, pid: str) -> Place | None:
    if not paths.ID.fullmatch(str(pid or "")):
        return None
    return next((p for p in of(expert) if p.id == pid), None)


def of_path(path: str) -> tuple[store.Expert, Place] | tuple[None, None]:
    """`(expert, place)` for a path inside a place's own folder (its chat's target), else `(None, None)`."""
    hit = paths.place_of_path(path)
    s = store.get(hit[0]) if hit else None
    p = _load(s, hit[1]) if s else None
    return (s, p) if p else (None, None)


def for_dir(expert: store.Expert, folder: str) -> Place | None:
    """The expert's place for `folder` (a normalised path), when it has one."""
    folder = _norm(folder)
    rows = of(expert)
    return next((p for p in rows if p.dir == folder), None) \
        or next((p for p in rows if os.path.realpath(p.dir) == os.path.realpath(folder)), None)


def checked_dir(expert: store.Expert, place: Place) -> str:
    """The folder a place is about, only while the expert still lives exactly there; else "". The one value the
    read grant, the edit refusal, a task's start folder and the learning run's sources come from."""
    return place.dir if place.dir and root_of(expert, place.dir) == place.dir else ""


def ensure(expert: store.Expert, folder: str) -> Place:
    """The expert's place in `folder`, made when missing ("Moved into <name>"). `store.Invalid` when the expert
    does not live there."""
    folder = _norm(folder)
    if root_of(expert, folder) != folder:
        raise store.Invalid(f"{expert.name} does not live in {folder}")
    with store._LOCK:
        place = for_dir(expert, folder)
        if place is not None:
            return place
        from fused_render.bots.paths import slug

        name = os.path.basename(folder) or folder
        pid = pid_of(folder)
        home = os.path.join(expert.home, paths.PLACES, f"{slug(name)}-{pid}")
        place = Place(id=pid, expert=expert.id, home=home, dir=folder, name=name, created=time.time())
        os.makedirs(os.path.join(home, paths.APP_DIR))
        hm.write_json(os.path.join(home, paths.PLACE_MANIFEST), place.manifest())
        hm.write_text(os.path.join(home, "memory.md"), "")
        rewrite_charter(expert, place)
        hm.ensure_settings(home)
    history.commit(expert.home, f"Moved into {place.name}", [os.path.relpath(home, expert.home)])
    return place


def leave(expert: store.Expert, place: Place) -> None:
    """The expert leaves one folder: its sessions there end, and its chat and that folder's memory move to
    `<root>/.state/trash/`. What it learned elsewhere stays; a later visit to the folder makes a new place."""
    from fused_render.claude_agent import agent_module

    agent = agent_module()
    scratch = paths.digest_dir(expert.id, place.id)
    for folder in (place.home, scratch):
        for run in agent._live_runs_in(folder, idle=True):
            agent._cancel_run(run["run_id"], interrupt_first=False)
    shutil.rmtree(scratch, ignore_errors=True)
    trash = os.path.join(paths.state_root(), "trash")
    os.makedirs(trash, exist_ok=True)
    with store._LOCK:
        shutil.move(place.home, os.path.join(trash, f"place-{place.id}-{int(time.time())}"))
    history.commit(expert.home, f"Left {place.name}", [paths.PLACES])


def rewrite_charter(expert: store.Expert, place: Place) -> bool:
    """Write the place's `CLAUDE.md` (the app's text); True when the file changed."""
    new = hm.PLACE_CHARTER.format(name=expert.name, folder=place.name, dir=place.dir, home=place.home,
                                  own=expert.home, rules=hm.MEMORY_RULES)
    path = os.path.join(place.home, "CLAUDE.md")
    if hm.read_text(path) == new:
        return False
    hm.write_text(path, new)
    return True


# --------------------------------------------------------------------- chat ---
#: The state keys a place adds to `chat.load`'s (`main`, `folded`, `sources`).
def _defaults() -> dict:
    return {"tasks": [], "task_notes": [], "last_digest": 0, "run": None}


def state(place: Place) -> dict:
    """The place's app state, `<place>/.expert/state.json`."""
    return {**_defaults(), **chat.load(place.home)}


def change(place: Place, fn) -> dict:
    """`fn(state)` edits the place's state in place; written back under `chat`'s lock."""
    def wrapped(d):
        for k, v in _defaults().items():
            d.setdefault(k, v)
        fn(d)
    return chat.change(place.home, wrapped)


def view(place: Place) -> dict:
    return chat.view(place.home)


def clear(place: Place) -> dict:
    return chat.clear(place.home)


def main_session(key: str) -> str:
    """The recorded chat of a place's start key `<id>:place.<pid>` ("" when none): a start that names no session
    continues it, since a place has ONE chat and it may be mounted twice."""
    s, place = by_key(key)
    return str(chat.load(place.home).get("main") or "") if place else ""


def record_start(key: str, session_id: str) -> None:
    """A place's chat answered its start with `session_id`: it is the chat now; an earlier one is folded."""
    s, place = by_key(key)
    if place is None or not session_id:
        return

    def fn(d):
        if d["main"] != session_id:
            if d["main"]:
                d["folded"].append({"session_id": d["main"], "at": time.time()})
            d["main"] = session_id
    chat.change(place.home, fn)


def split_key(key: str) -> tuple[str, str, str]:
    """`(expert id, kind, place id)` of a start key: `("ab12cd34", "place", "0f0f0f0f")` for
    `ab12cd34:place.0f0f0f0f`; the place id is "" for an expert's own kinds (`main`, `breakout`, `update`)."""
    spec_id, _, rest = str(key or "").partition(":")
    kind, _, pid = rest.partition(".")
    return spec_id, kind, pid


def by_key(key: str, kind: str = "place") -> tuple[store.Expert, Place] | tuple[None, None]:
    spec_id, k, pid = split_key(key)
    s = store.get(spec_id) if k == kind and pid else None
    place = get(s, pid) if s else None
    return (s, place) if place else (None, None)


# ------------------------------------------------------- what a task is handed ---
def defused(text: str) -> str:
    """Carried text cannot fake the `---` rules a prompt frames it with."""
    return re.sub(r"(?m)^(\s*)-{3,}", "\\1‒‒‒", text or "")


def brief(place: Place) -> str:
    """The place's memory as a prompt carries it: the newest lines within `BRIEF_CAP` ("" when it holds nothing)."""
    return defused(hm.clip_tail(hm.read_text(os.path.join(place.home, "memory.md")), BRIEF_CAP))


def task_context(file: str) -> list[dict]:
    """`[{name, dir, memory}]` for a task whose target is `file`: every expert that lives there, with what it
    knows about the folder. The place is made when missing, so its memory starts with the first task. Never
    raises."""
    out = []
    for s, folder in living(file):
        try:
            out.append({"name": s.name, "dir": folder, "memory": brief(ensure(s, folder))})
        except Exception:  # noqa: BLE001 — the expert is a help: the task starts without it
            logger.debug("experts: no place context for %s in %s", s.name, folder, exc_info=True)
    return out
