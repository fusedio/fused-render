"""Bot presets: ready-made bots for one site each (OpenBot `agents.presets` /
`apply_preset`, docs/bots.md §5).

`bots/presets/<key>/preset.json` (name, color, order, model, instructions,
optional `apps`, optional `setup`, optional `terminal_allow`) plus any number of playbook `.md` files in the Skills format
(`# title`, a `trigger:` line, numbered steps). The key doubles as the brand
icon the page draws on the avatar. `apps` names starter apps
(`bots/starters/<key>`, see starters.py) installed when a bot is made from the
preset, so its APP TOOLS are there on the first task. `setup` is a task the new
bot runs by itself right after its greeting (bot.create): the site presets use it
to open the sign-in page and pop the login window, so the user is asked to log in
the moment the bot exists instead of on its first real task. `terminal_allow` lists
command keys (`gh pr view`) seeded as "approved forever" terminal rules (docs §16);
they are inert until the user turns the bot's Terminal on, which a preset never does.
"""
from __future__ import annotations

import json
import os

from fused_render import capabilities
from fused_render.bots import paths as bpaths

HERE = os.path.dirname(os.path.abspath(__file__))
PRESETS_DIR = os.path.join(HERE, "presets")
#: Presets that drive software only one OS has: preset key -> the capability row
#: (fused_render/capabilities.py) it needs. A preset.json may name its own with `requires`.
#: One missing its capability is not listed and cannot be applied.
REQUIRES = {"mac": "apple_apps", "applenotes": "apple_apps"}


def _runs_here(key, preset, platform=None) -> bool:
    need = preset.get("requires") or REQUIRES.get(key)
    if not need:
        return True
    try:
        return capabilities.supported(str(need), platform)
    except KeyError:
        return False  # names a capability this build does not know: not offered


def presets(platform=None):
    """Every preset this OS can run, sorted by (order, name): [{key, name, color, order, model,
    instructions, setup, skills: [{name, title, trigger, body}], apps: [starter key]}]."""
    from fused_render.bots.bot import DEFAULT_MODEL, MODELS, Bot
    out = []
    try:
        keys = [k for k in os.listdir(PRESETS_DIR) if os.path.isfile(os.path.join(PRESETS_DIR, k, "preset.json"))]
    except OSError:
        return out
    for key in keys:
        d = os.path.join(PRESETS_DIR, key)
        try:
            with open(os.path.join(d, "preset.json"), encoding="utf-8") as f:
                p = json.load(f)
        except (OSError, ValueError):
            continue
        if not isinstance(p, dict) or not _runs_here(key, p, platform):
            continue
        skills = []
        for n in sorted(x for x in os.listdir(d) if x.endswith(".md") and x != "README.md"):
            try:
                with open(os.path.join(d, n), encoding="utf-8") as f:
                    title, trigger, body = Bot._parse_skill(f.read())
            except OSError:
                continue
            if title and trigger and body:
                skills.append({"name": n[:-3], "title": title, "trigger": trigger, "body": body})
        apps = p.get("apps") if isinstance(p.get("apps"), list) else []
        try:
            order = int(p.get("order") or 99)
        except (TypeError, ValueError):
            order = 99
        out.append({"key": key, "name": str(p.get("name") or key), "color": str(p.get("color") or "#767676"),
                    "order": order, "model": p.get("model") if p.get("model") in MODELS else DEFAULT_MODEL,
                    "instructions": str(p.get("instructions") or ""), "setup": str(p.get("setup") or "").strip(),
                    "skills": skills,
                    "terminal_allow": [str(k).strip() for k in (p.get("terminal_allow") if isinstance(p.get("terminal_allow"), list) else [])
                                       if str(k).strip()],
                    "apps": [str(a) for a in apps if a]})
    out.sort(key=lambda p: (p["order"], p["name"]))
    return out


def get(key):
    """The preset for `key`, else None."""
    return next((x for x in presets() if x["key"] == key), None) if key else None


def apply_preset(b, key, apps_root=None):
    """Copy a preset's playbooks into the bot, give it the brand icon, use the preset's
    standing rules as Instructions when the user typed none, and install the starter
    apps it relies on (preset.json `apps`) under the apps folder when they are missing,
    so the bot's APP TOOLS are there on its first task."""
    p = get(key)
    if not p:
        raise ValueError(f"unknown preset {key!r}")
    for sk in p["skills"]:
        b.skill_save(sk["title"], sk["trigger"], sk["body"], name=sk["name"])
    b.meta["preset"] = key
    if p["setup"]:
        b.meta["setup"] = p["setup"]  # read once by the greeting (bot.greet), then cleared
    b.meta["face"] = {"icon": key, "color": p["color"], "shape": ""}
    if not (b.meta.get("instructions") or "").strip():
        b.meta["instructions"] = p["instructions"].strip()
    if p["terminal_allow"]:
        from fused_render.bots import tools
        rules = [{"kind": "terminal", "key": k, "label": f"runs {k} … in its terminal", "source": p["name"]} for k in p["terminal_allow"]]
        b.meta["allow_rules"] = tools.clean_allow_rules(list(b.meta.get("allow_rules") or []) + rules)
    b.save()
    if p["apps"]:
        from fused_render.bots import starters
        root = apps_root or bpaths.apps_root()
        names = starters.ensure(p["apps"], root)
        if names:
            b.emit("system", f"Installed the {' and '.join(names)} app under {root} so this bot has its tools. "
                             "Open it from Apps to finish its setup.")
