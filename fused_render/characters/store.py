"""Characters and their residents: the manifests, and making them.

A character is made by the app (`seed.py` installs the shipped ones). A resident is made the first time its canvas
needs one: the user opens the bot in that canvas, or a task there ends a turn (`history.turn_ended`). Its
identity is the canvas's own id (the clone's `.fused-canvas.json`), so a renamed canvas keeps its resident; a
clone without a marker is known by `<env>/<name>`.
"""
from __future__ import annotations

import dataclasses
import os
import secrets
import shutil
import threading
import time

from fused_render.characters import history, paths
from fused_render.characters import home as hm

DEFAULT_MODEL = "sonnet"
DEFAULT_EFFORT = "medium"
SCOPES = ("canvas",)
#: A resident's stored place (D1695): `kind` says what the rest means. Nothing on disk is named after one kind.
PLACE_KEYS = ("kind", "id", "env", "name", "dir")
_LOCK = threading.RLock()


class Invalid(ValueError):
    """Its message is the sentence the user sees."""


@dataclasses.dataclass
class Character:
    id: str
    key: str
    name: str
    about: str
    home: str
    scope: str = "canvas"
    face: dict | None = None
    model: str = DEFAULT_MODEL
    effort: str = DEFAULT_EFFORT
    enabled: bool = True

    @property
    def plugin_name(self) -> str:
        """The prefix its skills carry in a session (`canvasbot:<skill>`)."""
        return "".join(ch for ch in self.name.lower() if ch.isalnum()) or "character"

    def manifest(self) -> dict:
        return {"id": self.id, "key": self.key, "name": self.name, "about": self.about, "scope": self.scope,
                "face": self.face, "model": self.model, "effort": self.effort, "enabled": self.enabled}


@dataclasses.dataclass
class Resident:
    id: str
    character: str
    home: str
    place: dict             # where it lives: {kind, id, name, dir}, plus what its kind adds (a canvas: env)
    created: float = 0.0

    @property
    def key(self) -> str:
        return f"res-{self.id}:main"

    def manifest(self) -> dict:
        return {"id": self.id, "character": self.character, "place": self.place, "created": self.created}


# --------------------------------------------------------------- characters ---
def _load(folder: str) -> Character | None:
    d = hm.read_json(os.path.join(folder, paths.MANIFEST), None)
    if not isinstance(d, dict) or not d.get("id"):
        return None
    return Character(id=str(d["id"]), key=str(d.get("key") or ""), name=str(d.get("name") or "Bot"),
                     about=str(d.get("about") or ""), home=folder, scope=str(d.get("scope") or "canvas"),
                     face=d.get("face") if isinstance(d.get("face"), dict) else None,
                     model=str(d.get("model") or DEFAULT_MODEL), effort=str(d.get("effort") or ""),
                     enabled=d.get("enabled") is not False)


def all() -> list[Character]:  # noqa: A001 — the contract's name, as in experts/store.py
    return sorted((c for c in (_load(f) for f in paths.scan().values()) if c), key=lambda c: c.name.lower())


def get(cid: str) -> Character | None:
    folder = paths.scan().get(str(cid or ""))
    return _load(folder) if folder else None


def by_key(key: str) -> Character | None:
    return next((c for c in all() if c.key == key), None)


def for_scope(scope: str) -> Character | None:
    """The character that lives in places of kind `scope` (one per scope), when it is switched on and the
    feature is (`seed.on`: it follows Canvases). Everything that acts for a character on its own (a task's
    injection, noting a task's turn, the nightly cycle) asks here, so switching Canvases off stops all of it."""
    from fused_render.characters import seed

    if not seed.on():
        return None
    return next((c for c in all() if c.scope == scope and c.enabled), None)


def create(key: str, name: str, about: str, *, scope: str = "canvas", face: dict | None = None,
           model: str = DEFAULT_MODEL, effort: str = DEFAULT_EFFORT) -> Character:
    from fused_render.bots.paths import slug

    if scope not in SCOPES:
        raise Invalid("Unknown scope.")
    with _LOCK:
        root = paths.root()
        folder, n = os.path.join(root, slug(name)), 1
        while os.path.lexists(folder):
            n += 1
            folder = os.path.join(root, f"{slug(name)}-{n}")
        c = Character(id=secrets.token_hex(4), key=key, name=" ".join(name.split())[:80],
                      about=" ".join(about.split())[:300], home=folder, scope=scope, face=face, model=model,
                      effort=effort)
        for d in ("skills", "lessons", "lessons-archive", paths.RESIDENTS, paths.APP_DIR):
            os.makedirs(os.path.join(folder, d), exist_ok=True)
        hm.write_json(os.path.join(folder, paths.MANIFEST), c.manifest())
        hm.write_text(os.path.join(folder, "memory.md"), "")
        hm.write_json(os.path.join(folder, "skills.json"), {})
        hm.write_text(os.path.join(folder, ".gitignore"), hm.GITIGNORE)
        history.init(folder)
        paths._reset()
        return c


def update(cid: str, **fields) -> Character:
    """Change `model`, `effort` or `enabled`; one "Settings" commit."""
    with _LOCK:
        c = get(cid)
        if c is None:
            raise Invalid("No such bot.")
        if "model" in fields:
            model = str(fields["model"] or "").strip()
            if not model or len(model) > 80:
                raise Invalid("Pick a model.")
            c.model = model
        if "effort" in fields:
            effort = str(fields["effort"] or "").strip()
            if effort not in ("", "low", "medium", "high", "xhigh", "max"):
                raise Invalid("Unknown thinking level.")
            c.effort = effort
        if "enabled" in fields:
            c.enabled = bool(fields["enabled"])
        hm.write_json(os.path.join(c.home, paths.MANIFEST), c.manifest())
        history.commit(c.home, "Settings", [paths.MANIFEST])
        return c


def state(c: Character) -> dict:
    d = hm.read_json(os.path.join(c.home, paths.APP_DIR, "state.json"), {})
    return {"last_cycle": 0, "cycle": None, **(d if isinstance(d, dict) else {})}


def change_state(c: Character, fn) -> dict:
    with _LOCK:
        d = state(c)
        fn(d)
        hm.write_json(os.path.join(c.home, paths.APP_DIR, "state.json"), d)
    return d


# ---------------------------------------------------------------- residents ---
def _load_resident(folder: str) -> Resident | None:
    d = hm.read_json(os.path.join(folder, paths.RESIDENT_MANIFEST), None)
    if not isinstance(d, dict) or not d.get("id") or not isinstance(d.get("place"), dict):
        return None
    place = {k: str(d["place"].get(k) or "") for k in PLACE_KEYS}
    place["dir"] = _checked_dir(place)
    return Resident(id=str(d["id"]), character=str(d.get("character") or ""), home=folder, place=place,
                    created=float(d.get("created") or 0))


def _checked_dir(canvas: dict) -> str:
    """The manifest's folder, only when it IS the clone folder of the canvas the manifest names; else "" (so is a
    place of a kind this build does not know).
    The manifest is in a folder the resident's own session can write, and this path decides what that session may
    read, what it may not edit and where its tasks start: a path that is not that canvas's clone is no path."""
    from fused_render import canvases

    if canvas.get("kind") != "canvas":
        return ""
    try:
        found = canvases.clone_dir_for(canvas["dir"]) if canvas.get("dir") else None
    except Exception:  # noqa: BLE001 — cannot tell: not a clone
        found = None
    if found is None or (found[0], found[1]) != (canvas.get("env"), canvas.get("name")) \
            or os.path.normpath(found[2]) != os.path.normpath(canvas["dir"]):
        return ""
    return canvas["dir"]


def residents(c: Character) -> list[Resident]:
    return [r for r in (_load_resident(f) for f in paths.scan_residents(c.home).values()) if r]


def resident(rid: str) -> tuple[Character, Resident] | tuple[None, None]:
    """`(character, resident)` for a resident id, else `(None, None)`."""
    for c in all():
        folder = paths.scan_residents(c.home).get(str(rid or ""))
        r = _load_resident(folder) if folder else None
        if r:
            return c, r
    return None, None


def canvas_of(path: str) -> dict | None:
    """The live canvas clone `path` is, or sits inside, as a place: `{kind, id, env, name, dir}`, else None (a reference copy, a
    folder that is not a canvas, Canvases switched off). `id` is the clone's marker id, else `<env>/<name>`."""
    from fused_render import canvas_marker, canvases

    try:
        found = canvases.clone_dir_for(os.path.abspath(os.path.expanduser(str(path or ""))))
        if found is None:
            return None
        env, name, folder = found
        if not os.path.isdir(folder) or canvas_marker.is_reference(folder):
            return None
        marker = canvas_marker.read(folder)
    except Exception:  # noqa: BLE001 — cannot tell: not a canvas
        return None
    return {"kind": "canvas", "id": (marker.id if marker and marker.id else f"{env}/{name}"), "env": env,
            "name": name, "dir": folder}


def _same_place(a: dict, b: dict) -> bool:
    if a.get("kind") != b.get("kind"):
        return False
    if a.get("id") and a.get("id") == b.get("id"):
        return True
    # By name only while one side has no real id yet (`<env>/<name>` stands in for a clone without a marker):
    # two canvases with ids of their own are two canvases, even when the second took the first's old name.
    placeholder = lambda c: not c.get("id") or c.get("id") == f"{c.get('env')}/{c.get('name')}"  # noqa: E731
    return (a.get("env"), a.get("name")) == (b.get("env"), b.get("name")) and (placeholder(a) or placeholder(b))


def resident_for(c: Character, place: dict) -> Resident | None:
    """The character's resident in `place`, its record moved along when the place was renamed or gained its id."""
    for r in residents(c):
        if _same_place(r.place, place):
            if r.place != place:
                with _LOCK:
                    r.place = dict(place)
                    hm.write_json(os.path.join(r.home, paths.RESIDENT_MANIFEST), r.manifest())
                    hm.rewrite_charter(r.home, c.name, c.about, r.place)
                    history.commit(c.home, "Settings", [os.path.relpath(r.home, c.home)])
            return r
    return None


def ensure_resident(c: Character, place: dict) -> Resident:
    """The resident of `c` in `place`, made when it is missing."""
    from fused_render.bots.paths import slug

    with _LOCK:
        r = resident_for(c, place)
        if r is not None:
            return r
        rid = secrets.token_hex(4)
        folder = os.path.join(c.home, paths.RESIDENTS, f"{slug(place.get('name'))}-{rid}")
        r = Resident(id=rid, character=c.id, home=folder, place=dict(place), created=time.time())
        for d in ("inbox", "inbox-archive", paths.RES_APP_DIR, ".claude"):
            os.makedirs(os.path.join(folder, d), exist_ok=True)
        hm.write_json(os.path.join(folder, paths.RESIDENT_MANIFEST), r.manifest())
        hm.write_text(os.path.join(folder, "memory.md"), "")
        hm.rewrite_charter(folder, c.name, c.about, r.place)
        hm.ensure_settings(folder)
        history.commit(c.home, f"Moved into {place.get('name')}", [os.path.relpath(folder, c.home)])
        paths._reset()
        return r


def delete_resident(c: Character, r: Resident) -> None:
    """Move a resident's folder to the trash (its canvas is gone and the user removed it)."""
    with _LOCK:
        trash = os.path.join(paths.state_root(), "trash", f"{r.id}-{int(time.time())}")
        os.makedirs(os.path.dirname(trash), exist_ok=True)
        shutil.move(r.home, trash)
        history.commit(c.home, f"Left {r.place.get('name')}", [paths.RESIDENTS])
        paths._reset()


def res_state(r: Resident) -> dict:
    d = hm.read_json(os.path.join(r.home, paths.RES_APP_DIR, "state.json"), {})
    return {"main": None, "folded": [], "sources": {}, "tasks": [], "task_notes": [], "run": None,
            "last_digest": 0, **(d if isinstance(d, dict) else {})}


def change_res_state(r: Resident, fn) -> dict:
    with _LOCK:
        d = res_state(r)
        fn(d)
        hm.write_json(os.path.join(r.home, paths.RES_APP_DIR, "state.json"), d)
    return d


def live_runs(folder: str) -> list[dict]:
    """Agent runs with a turn open in `folder`."""
    from fused_render.claude_agent import agent_module

    return list(agent_module()._live_runs_in(folder))
