"""The experts the user keeps: one home folder each under `paths.root()`, its manifest `expert.json` the
record. Nothing is cached: every read is a file read.
"""
from __future__ import annotations

import os
import re
import shutil
import threading
import time
import uuid
from dataclasses import dataclass

from fused_render.experts import history, paths
from fused_render.experts import home as hm

NAME_MAX = 80
ABOUT_MAX = 300
#: The agents an expert may run on (`Expert.backend`); the first is the default.
BACKENDS = ("claude", "copilot", "cursor")


def run_backend(backend: str) -> str:
    """The agent an expert set to `backend` runs on: `backend` while it is switched on in Preferences, else the
    next of `BACKENDS` that is, so an expert keeps working when its agent is turned off (`settle_backend` saves
    the move). With neither on (only agents no expert can run on are) it stays `backend`, and a start says it
    is off."""
    from fused_render.agent_backends import registry

    backend = backend if backend in BACKENDS else BACKENDS[0]
    if registry.is_enabled(backend):
        return backend
    return next((b for b in BACKENDS if registry.is_enabled(b)), backend)
_LOCK = threading.Lock()


@dataclass
class Expert:
    id: str
    name: str
    about: str
    folder: str
    face: dict | None
    home: str
    #: The agent its sessions run on (`BACKENDS`): the main chat, a breakout and the learning run alike.
    backend: str = "claude"

    def manifest(self) -> dict:
        return {"id": self.id, "name": self.name, "about": self.about, "folder": self.folder, "face": self.face,
                "backend": self.backend}


class Invalid(ValueError):
    """A create/update argument the user must fix; its message is the sentence the route answers."""


class Taken(Invalid):
    pass


def _load(folder: str) -> Expert | None:
    m = hm.read_json(os.path.join(folder, paths.MANIFEST), None)
    if not isinstance(m, dict) or not m.get("id"):
        return None
    backend = m.get("backend") if m.get("backend") in BACKENDS else "claude"  # a manifest from before the field
    return Expert(id=m["id"], name=m.get("name") or m["id"], about=m.get("about") or "",
                      folder=m.get("folder") or "", face=m.get("face") or None, home=folder, backend=backend)


def all() -> list[Expert]:  # noqa: A001
    found = (_load(f) for f in paths.scan().values())
    return sorted((s for s in found if s), key=lambda s: s.name.lower())


def get(spec_id: str) -> Expert | None:
    s = _load(paths.home(spec_id)) if spec_id else None
    return s if s and s.id == spec_id else None


def find(key: str) -> Expert | None:
    """By id, then by name (case-insensitive, whitespace folded)."""
    key = " ".join((key or "").split())
    return get(key) or next((s for s in all() if s.name.lower() == key.lower()), None) if key else None


def for_folder(path: str) -> list[str]:
    """Names of the experts whose folder holds `path`."""
    p = os.path.normpath(os.path.abspath(path or ""))
    return [s.name for s in all() if s.folder and (p == s.folder or p.startswith(s.folder.rstrip(os.sep) + os.sep))]


def _clean(fields: dict, own_id: str = "") -> dict:
    out = {}
    if "name" in fields:
        out["name"] = " ".join(str(fields["name"] or "").split())[:NAME_MAX]
        if not out["name"]:
            raise Invalid("An expert needs a name")
        other = find(out["name"])
        if other and other.id != own_id:
            raise Taken(f"An expert named {out['name']} already exists")
    if "about" in fields:
        out["about"] = " ".join(str(fields["about"] or "").split())[:ABOUT_MAX]
        if not out["about"]:
            raise Invalid("Say what the expert knows")
    if "folder" in fields:
        f = os.path.expanduser(str(fields["folder"] or "").strip())
        if f and not os.path.isdir(f):
            raise Invalid(f"{f} is not a folder")
        out["folder"] = os.path.normpath(os.path.abspath(f)) if f else ""
    if "face" in fields:
        if fields["face"] is not None and not isinstance(fields["face"], dict):
            raise Invalid("'face' must be an object")
        out["face"] = fields["face"] or None
    if "backend" in fields:
        # Which agent runs its sessions. Only the harnesses the expert seams are built for (launch.py): a
        # session needs the services' MCP servers, an appended sentence and the gated tools' cards, which
        # agent.py hands to Claude (`_claude_argv`), Copilot (`_copilot_argv`) and Cursor (`_cursor_argv`).
        b = str(fields["backend"] or "claude")
        if b not in BACKENDS:
            raise Invalid("An expert runs on Claude, Copilot or Cursor")
        out["backend"] = b
    return out


def create(name: str, about: str, folder: str = "", face: dict | None = None, *, subject: str = "",
           skills: dict[str, str] | None = None, backend: str = "claude") -> Expert:
    """A new home with its first commit. `subject` (a charter section) and `skills` (`{name: SKILL.md text}`) are
    the shipped Canvas expert's content."""
    with _LOCK:
        f = _clean({"name": name, "about": about, "folder": folder, "face": face, "backend": backend})
        slug = re.sub(r"[^a-z0-9]+", "-", f["name"].lower()).strip("-")[:48] or "expert"
        home, n = os.path.join(paths.root(), slug), 2
        while os.path.exists(home):
            home, n = os.path.join(paths.root(), f"{slug}-{n}"), n + 1
        s = Expert(id=uuid.uuid4().hex[:8], home=home, **f)
        os.makedirs(home)
        hm.lay_out(home, s.manifest(), subject)
        for skill, text in (skills or {}).items():
            hm.write_text(hm.skill_path(home, skill), text)
        paths._reset()
    history.init(home)
    return s


def update(spec_id: str, **fields) -> Expert:
    s = get(spec_id)
    if s is None:
        raise KeyError(spec_id)
    was = s.backend
    for k, v in _clean(fields, s.id).items():
        setattr(s, k, v)
    hm.write_json(os.path.join(s.home, paths.MANIFEST), s.manifest())
    hm.rewrite_charter(s.home, s.name, s.about)
    history.commit(s.home, "Settings", [paths.MANIFEST, "CLAUDE.md"])
    if s.backend != was:
        # A new agent is a new chat (a session never changes agent): the main chat is folded as Clear folds it,
        # so the page still shows it as the earlier conversation and the next message starts on the new agent.
        from fused_render.experts import chat

        chat.clear(s.home)
    return s


def settle_backend(s: Expert) -> Expert:
    """Move an expert whose agent is switched off to the next one that is on (`run_backend`) and save it in the
    manifest, as picking that agent in its dialog would (`update`, which also folds its main chat): it stays there
    when the old agent comes back on. Called
    where an expert is read for the page or started (routes.py, update.start); a write that fails leaves the
    expert running on the new agent for this call all the same."""
    want = run_backend(s.backend)
    if want == s.backend:
        return s
    try:
        return update(s.id, backend=want)
    except (OSError, KeyError):
        s.backend = want
        return s


def live_runs(home: str) -> list[dict]:
    """Agent runs with a turn open in the folder: a home (main chat, breakouts) or a learning run's tree."""
    from fused_render.claude_agent import agent_module

    return list(agent_module()._live_runs_in(home))


def delete(spec_id: str) -> None:
    """End every session in the home, then move it to `<root>/.state/trash/<id>-<ts>/` (recoverable by hand)."""
    s = get(spec_id)
    if s is None:
        raise KeyError(spec_id)
    from fused_render.claude_agent import agent_module

    agent = agent_module()
    tree = paths.learn_dir(s.id)  # a learning run's own working tree
    for folder in (s.home, tree):
        for run in agent._live_runs_in(folder, idle=True):
            agent._cancel_run(run["run_id"], interrupt_first=False)
    shutil.rmtree(tree, ignore_errors=True)
    trash = os.path.join(paths.state_root(), "trash")
    os.makedirs(trash, exist_ok=True)
    shutil.move(s.home, os.path.join(trash, f"{s.id}-{int(time.time())}"))
    paths._reset()
