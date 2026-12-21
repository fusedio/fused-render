"""A character's skills, as the Claude Code plugin a session is handed (`--plugin-dir`).

The skills live in the home (`skills/<name>/SKILL.md`), with their bookkeeping in `skills.json`:
`{name: {origin: shipped|learned|user, off: bool, learned_at}}`. A session never gets the home itself as a
plugin: `build` copies only each switched-on skill's SKILL.md into `<root>/.state/plugin/<cid>/`, so nothing
else a session may have left in the home (a hooks file, a command, an agent) is ever loaded as plugin content.
A session lists them as `<plugin name>:<skill>` (`canvasbot:<skill>`).
"""
from __future__ import annotations

import json
import os
import shutil
import threading
import time

from fused_render.characters import paths, store
from fused_render.characters import home as hm

SKILLS_MAX = 40
_LOCK = threading.Lock()


def _meta(c: store.Character) -> dict:
    d = hm.read_json(os.path.join(c.home, "skills.json"), {})
    return d if isinstance(d, dict) else {}


def _write_meta(c: store.Character, d: dict) -> None:
    hm.write_json(os.path.join(c.home, "skills.json"), d)


def _path(c: store.Character, name: str) -> str:
    return os.path.join(c.home, "skills", name, "SKILL.md")


def skills(c: store.Character) -> list[dict]:
    """`[{name, description, body, off, origin, learned_at}]`, by name."""
    meta = _meta(c)
    try:
        names = sorted(os.listdir(os.path.join(c.home, "skills")))
    except OSError:
        return []
    out = []
    for n in names:
        if not hm.SKILL_NAME.fullmatch(n) or os.path.islink(os.path.join(c.home, "skills", n)):
            continue
        text = hm.read_text(_path(c, n), None)
        if text is None:
            continue
        m = meta.get(n) if isinstance(meta.get(n), dict) else {}
        out.append({"name": n, "description": hm.frontmatter(text).get("description", ""), "body": hm.skill_body(text),
                    "off": bool(m.get("off")), "origin": m.get("origin") if m.get("origin") in ("shipped", "learned") else "user",
                    "learned_at": float(m.get("learned_at") or 0)})
    return out


def save(c: store.Character, name: str, description: str | None, body: str | None, *, off: bool | None = None,
         new: bool = False, origin: str = "user") -> dict:
    """Write one skill (the pane's form, the seed, a landed learning run) and answer its row. `ValueError` with
    the user's sentence when it cannot be written."""
    name = (name or "").strip()
    if not hm.SKILL_NAME.fullmatch(name):
        raise ValueError("A skill's name is lowercase letters, digits and dashes, starting with a letter or digit.")
    with _LOCK:
        path = _path(c, name)
        exists = os.path.isfile(path)
        if new and exists:
            raise ValueError("A skill with this name already exists. Edit that one, or use another name.")
        if not new and not exists:
            raise ValueError("There is no such skill.")
        if new and len(skills(c)) >= SKILLS_MAX:
            raise ValueError(f"A bot holds at most {SKILLS_MAX} skills. Remove one first.")
        if description is not None or body is not None or new:
            old = hm.read_text(path) if exists else ""
            desc = " ".join((description if description is not None else hm.frontmatter(old).get("description", "")).split())
            text = body if body is not None else hm.skill_body(old)
            if not desc:
                raise ValueError("Say when to use this skill: a session picks a skill by its description.")
            if len(desc) > hm.SKILL_DESC_CAP or len(text or "") > hm.SKILL_BODY_CAP:
                raise ValueError(f"A skill holds at most {hm.SKILL_DESC_CAP} characters of description and "
                                 f"{hm.SKILL_BODY_CAP} of instructions.")
            hm.write_text(path, hm.skill_text(name, desc, text or ""))
        meta = _meta(c)
        m = meta.get(name) if isinstance(meta.get(name), dict) else {}
        if new:
            m = {"origin": origin, **({"learned_at": time.time()} if origin == "learned" else {})}
        if off is not None:
            m["off"] = bool(off)
        meta[name] = m
        _write_meta(c, meta)
    return next(s for s in skills(c) if s["name"] == name)


def delete(c: store.Character, name: str) -> None:
    name = (name or "").strip()
    with _LOCK:
        folder = os.path.join(c.home, "skills", name)
        if not hm.SKILL_NAME.fullmatch(name) or os.path.islink(folder) or not os.path.isdir(folder):
            raise ValueError("There is no such skill.")
        shutil.rmtree(folder)
        meta = _meta(c)
        meta.pop(name, None)
        _write_meta(c, meta)


def build(c: store.Character) -> str:
    """Write the plugin a session of this character (or a task it helps) loads, and answer its folder; "" when the
    character has no skill switched on."""
    on = [s for s in skills(c) if not s["off"]]
    dest = paths.plugin_dir(c.id)
    with _LOCK:
        want = {s["name"]: hm.skill_text(s["name"], s["description"], s["body"]) for s in on}
        root = os.path.join(dest, "skills")
        try:
            have = set(os.listdir(root))
        except OSError:
            have = set()
        for gone in have - set(want):
            shutil.rmtree(os.path.join(root, gone), ignore_errors=True)
        for name, text in want.items():
            p = os.path.join(root, name, "SKILL.md")
            if hm.read_text(p, None) != text:
                hm.write_text(p, text)
        manifest = json.dumps({"name": c.plugin_name, "version": "1.0.0",
                               "description": f"What {c.name} learned across the user's canvases."}, indent=2) + "\n"
        mp = os.path.join(dest, ".claude-plugin", "plugin.json")
        if hm.read_text(mp, None) != manifest:
            hm.write_text(mp, manifest)
    return dest if on else ""
