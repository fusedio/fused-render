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
from dataclasses import dataclass, field

from fused_render.experts import history, paths
from fused_render.experts import home as hm

NAME_MAX = 80
ABOUT_MAX = 300
#: The agents an expert may run on (`Expert.backend`); the first is the default.
BACKENDS = ("claude", "copilot", "cursor")
#: The model and effort a new expert's sessions run on (`Expert.model` / `Expert.effort`): fixed per expert, set in
#: its dialog, never the chat's pills. An older manifest without the fields reads as these.
DEFAULT_MODEL = "sonnet"
DEFAULT_EFFORT = "medium"
MODEL_MAX = 80
_MODEL_RE = re.compile(r"[A-Za-z0-9._/:\[\]-]{1,%d}" % MODEL_MAX)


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


def default_model(backend: str) -> str:
    """The model a new expert on `backend` runs on: Sonnet on Claude, else the agent's own default."""
    from fused_render.agent_backends import registry

    return DEFAULT_MODEL if backend == "claude" else registry.get(backend).default_model


def default_effort(backend: str) -> str:
    """The effort a new expert on `backend` runs on: medium where the agent takes a level, "" (its own default)
    where it takes none (Cursor)."""
    from fused_render.agent_backends import registry

    return DEFAULT_EFFORT if DEFAULT_EFFORT in registry.get(backend).efforts else ""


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
    #: The model and effort every one of its sessions runs on (main chat, breakout, learning run, an app's
    #: message): fixed here, so the user never re-picks them per turn. `effort` "" is the agent's own default.
    model: str = DEFAULT_MODEL
    effort: str = DEFAULT_EFFORT
    #: The `fused-app-id` of the app that owns it (experts/owned.py), "" for an expert of the user's own.
    app: str = ""
    #: The patterns of the folders it lives in (places.py); none: it lives nowhere.
    places: list[str] = field(default_factory=list)

    def manifest(self) -> dict:
        return {"id": self.id, "name": self.name, "about": self.about, "folder": self.folder, "face": self.face,
                "backend": self.backend, "model": self.model, "effort": self.effort, "app": self.app,
                "places": list(self.places)}


class Invalid(ValueError):
    """A create/update argument the user must fix; its message is the sentence the route answers."""


class Taken(Invalid):
    pass


def _load(folder: str) -> Expert | None:
    m = hm.read_json(os.path.join(folder, paths.MANIFEST), None)
    if not isinstance(m, dict) or not m.get("id"):
        return None
    backend = m.get("backend") if m.get("backend") in BACKENDS else "claude"  # a manifest from before the field
    # A manifest from before the fields: the agent's own default model (Copilot's "auto", not Sonnet, which it
    # would refuse at spawn and the dialog could not save beside).
    model = m.get("model") if isinstance(m.get("model"), str) and _MODEL_RE.fullmatch(m["model"]) \
        else default_model(backend)
    effort = m.get("effort") if isinstance(m.get("effort"), str) and len(m["effort"]) <= 16 else default_effort(backend)
    from fused_render.experts import places

    return Expert(id=m["id"], name=m.get("name") or m["id"], about=m.get("about") or "",
                      folder=m.get("folder") or "", face=m.get("face") or None, home=folder, backend=backend,
                      model=model, effort=effort, app=m.get("app") if isinstance(m.get("app"), str) else "",
                      places=places.approved(m["id"]))  # never the manifest's own copy (places.approved)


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


def _clean(fields: dict, own_id: str = "", backend: str = "claude") -> dict:
    """`backend` is the expert's current agent, which a model or effort is checked against when the fields do not
    name a new one."""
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
    if "model" in fields or "effort" in fields:
        # Fixed per expert. The model is an id of its agent's catalog (or one the catalog has not caught up
        # with: only another agent's model is refused, `registry.foreign_model_error`); the effort one of the
        # agent's levels, or "" for the agent's own default.
        from fused_render.agent_backends import registry

        backend = out.get("backend") or backend or "claude"
        if "model" in fields:
            model = str(fields["model"] or "").strip()
            if not model or not _MODEL_RE.fullmatch(model):
                raise Invalid("An expert needs a model")
            foreign = registry.foreign_model_error(backend, model)
            if foreign:
                raise Invalid(foreign["error"])
            out["model"] = model
        if "effort" in fields:
            effort = str(fields["effort"] or "").strip()
            if effort and effort not in registry.get(backend).efforts:
                raise Invalid(f"{effort!r} is not an effort {registry.get(backend).label} offers")
            out["effort"] = effort
    if "app" in fields:
        # The owning app's `fused-app-id` (experts/owned.py). Set by `owned.link` / `owned.apply` only, never from a
        # package or a form: an id that is not one is refused rather than stored, since `owned.local` matches on it.
        from fused_render import app_id

        app = str(fields["app"] or "").strip()
        if app and not app_id.is_valid(app):
            raise Invalid(f"{app!r} is not an app id")
        out["app"] = app
    if "places" in fields:
        from fused_render.experts import places

        out["places"] = places.clean(fields["places"])
    return out


def create(name: str, about: str, folder: str = "", face: dict | None = None, *, subject: str = "",
           skills: dict[str, str] | None = None, backend: str = "claude", model: str = "",
           effort: str | None = None, app: str = "", places: list | None = None) -> Expert:
    """A new home with its first commit. `subject` (a charter section) and `skills` (`{name: SKILL.md text}`) are
    the shipped Canvas expert's content. `model` "" and `effort` None are the agent's defaults (`default_model`,
    `default_effort`). `app` is the owning app's id, in the first manifest already when an app's packed file
    installs it (`owned.apply`), so no window exists in which the new expert is nobody's. `places`: the patterns
    of the folders it lives in (places.py)."""
    with _LOCK:
        f = _clean({"name": name, "about": about, "folder": folder, "face": face, "backend": backend,
                    "model": model or default_model(backend),
                    "effort": default_effort(backend) if effort is None else effort, "app": app,
                    "places": places})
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
    if s.places:
        from fused_render.experts import places as places_mod

        places_mod.approve(s.id, s.places)
    history.init(home)
    return s


def update(spec_id: str, **fields) -> Expert:
    s = get(spec_id)
    if s is None:
        raise KeyError(spec_id)
    was = s.backend
    cleaned = _clean(fields, s.id, s.backend)
    if cleaned.get("backend", was) != was and "model" not in cleaned:
        # A new agent has its own catalog: the old pick would be foreign there (or fail at spawn), so it
        # starts on the agent's default pair, as a new expert on that agent would.
        cleaned.setdefault("model", default_model(cleaned["backend"]))
        cleaned.setdefault("effort", default_effort(cleaned["backend"]))
    for k, v in cleaned.items():
        setattr(s, k, v)
    if "places" in cleaned:
        from fused_render.experts import places

        places.approve(s.id, s.places)
    hm.write_json(os.path.join(s.home, paths.MANIFEST), s.manifest())
    hm.rewrite_charter(s.home, s.name, s.about)
    history.commit(s.home, "Settings", [paths.MANIFEST, "CLAUDE.md"])
    if s.backend != was:
        # A new agent is a new chat (a session never changes agent): the main chat is folded as Clear folds it,
        # so the page still shows it as the earlier conversation and the next message starts on the new agent.
        from fused_render.experts import chat, places

        chat.clear(s.home)
        for place in places.of(s):  # each folder's chat too: its recorded session is the old agent's
            places.clear(place)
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
        # The same expert `update` would have returned: on the new agent, on its default pair (the old model
        # is the old agent's).
        s.backend, s.model, s.effort = want, default_model(want), default_effort(want)
        return s


def live_runs(home: str) -> list[dict]:
    """Agent runs with a turn open in the folder: a home (main chat, breakouts) or a learning run's tree."""
    from fused_render.claude_agent import agent_module

    return list(agent_module()._live_runs_in(home))


def delete(spec_id: str, *, tombstone: bool = True) -> None:
    """End every session in the home, then move it to `<root>/.state/trash/<id>-<ts>/` (recoverable by hand).

    An expert an app owns leaves a tombstone (`owned.remember_deleted`), so the app's packed file does not
    install it again on the next open, and when it is the app's SOURCE (the author's), its home folder stops
    carrying it (`owned.unship_deleted`, given the home `owned.remember_deleted` read before the move).
    `tombstone=False` is for the deletes that must not: an app's uninstall (`owned.forget_app`) and the rollback of
    an install that went wrong."""
    s = get(spec_id)
    if s is None:
        raise KeyError(spec_id)
    owned = None
    home = None
    if tombstone and s.app:
        from fused_render.experts import owned

        # Before the home moves: it reads the home's lineage and the app folder it belongs to (its origin.json).
        home = owned.remember_deleted(s)
    from fused_render.claude_agent import agent_module

    agent = agent_module()
    tree = paths.learn_dir(s.id)  # a learning run's own working tree
    from fused_render.experts import places

    # Its places' chats, and their learning runs' folders.
    held = [(p.home, paths.digest_dir(s.id, p.id)) for p in places.of(s)]
    for folder in (s.home, tree, *(f for pair in held for f in pair)):
        for run in agent._live_runs_in(folder, idle=True):
            agent._cancel_run(run["run_id"], interrupt_first=False)
    for folder in (tree, *(scratch for _, scratch in held)):
        shutil.rmtree(folder, ignore_errors=True)
    trash = os.path.join(paths.state_root(), "trash")
    os.makedirs(trash, exist_ok=True)
    shutil.move(s.home, os.path.join(trash, f"{s.id}-{int(time.time())}"))
    paths._reset()
    if owned is not None:
        # After the move: a pack racing this finds no expert and writes nothing. The source of an app's expert
        # stops travelling with the app (its meta line and packed file go); never raises.
        owned.unship_deleted(s, home)
