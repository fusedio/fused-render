"""The shipped characters: installed once each, while Canvases are on.

`shipped/<key>/character.json` (`name`, `about`, `scope`, `face`) and `shipped/<key>/skills/*.md` (a `# Title`
line, a `trigger:` line, then the body), turned into skills of origin `shipped`. A character whose key is already
installed is left alone; an app update brings new text to a shipped skill the user has not edited.
"""
from __future__ import annotations

import json
import logging
import os
import time

from fused_render.characters import history, plugin, store
from fused_render.characters import home as hm

logger = logging.getLogger(__name__)
SHIPPED = os.path.join(os.path.dirname(os.path.abspath(__file__)), "shipped")


def _skills(key: str) -> list[tuple[str, str, str]]:
    folder = os.path.join(SHIPPED, key, "skills")
    out = []
    try:
        names = sorted(n for n in os.listdir(folder) if n.endswith(".md"))
    except OSError:
        return out
    for n in names:
        text = hm.read_text(os.path.join(folder, n))
        lines = text.splitlines()
        title = lines[0].lstrip("# ").strip() if lines else n[:-3]
        trig = next((ln.partition(":")[2].strip() for ln in lines[1:4] if ln.lower().startswith("trigger:")), "")
        body = "\n".join(ln for ln in lines[1:] if not ln.lower().startswith("trigger:")).strip()
        out.append((n[:-3], f"{title}. Use when {trig}" if trig else title, body))
    return out


def on() -> bool:
    try:
        from fused_render.shell import prefs

        return bool(prefs.canvases_enabled())
    except Exception:  # noqa: BLE001
        return False


def seed() -> None:
    """Install the shipped characters that are not there yet, and refresh their untouched shipped skills."""
    if not on():
        return
    try:
        keys = sorted(k for k in os.listdir(SHIPPED) if os.path.isfile(os.path.join(SHIPPED, k, "character.json")))
    except OSError:
        return
    for key in keys:
        with open(os.path.join(SHIPPED, key, "character.json"), encoding="utf-8") as f:
            m = json.load(f)
        c = store.by_key(key)
        if c is None:
            c = store.create(key, m["name"], m["about"], scope=m.get("scope") or "canvas", face=m.get("face"))
            # The first cycle is the first night after it arrives, not ten minutes after its first conversation.
            store.change_state(c, lambda d: d.update(last_cycle=time.time()))
        have = {s["name"]: s for s in plugin.skills(c)}
        stamp_path = os.path.join(c.home, ".character", "shipped.json")
        stamp = hm.read_json(stamp_path, {})
        changed = False
        for name, desc, body in _skills(key):
            text = hm.skill_text(name, desc, body)
            cur = have.get(name)
            try:
                if cur is None:
                    if name not in stamp:   # one the user deleted stays deleted
                        plugin.save(c, name, desc, body, new=True, origin="shipped")
                        changed = True
                elif cur["origin"] == "shipped" and stamp.get(name) == hm.skill_text(name, cur["description"], cur["body"]) \
                        and stamp.get(name) != text:
                    plugin.save(c, name, desc, body)
                    changed = True
            except ValueError:
                logger.warning("characters: shipped skill %s not installed", name, exc_info=True)
            stamp[name] = text
        hm.write_json(stamp_path, stamp)
        if changed:
            history.commit(c.home, "Settings", ["skills", "skills.json"])
