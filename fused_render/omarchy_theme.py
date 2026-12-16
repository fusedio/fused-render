"""The current Omarchy desktop theme, read from disk.

Omarchy keeps the active theme under `~/.local/state/omarchy/current/`:
`theme/colors.toml` (the palette), `theme.name` (its slug) and `theme.generation`
(rewritten on every `omarchy theme set`, which is what the frontend watches).

`read_theme()` answers with the palette fully resolved (every alias and
derived shade filled in) and holds no state, so each call reflects the theme on
disk now. Paths come from `Path.home()` at call time so a test can point HOME
at a tmp dir. Not on Omarchy, or an unreadable palette, is `None`: the caller
treats that as "no live theme", never as an error, and answers with
`fallback_theme()` instead: Omarchy's own default theme, Tokyo Night.

Resolution prefers Omarchy's own `omarchy-theme-color --all` when it is on PATH,
so the palette matches what every themed app on the desktop gets. The Python
resolver below is the same cascade for a machine without that tool.
"""
from __future__ import annotations

import re
import shutil
import subprocess
import tomllib
from pathlib import Path

_HEX = re.compile(r"^#[0-9a-fA-F]{6}$")

# colorN -> the semantic name Omarchy aliases it to.
_ANSI = {
    "color0": "background", "color1": "red", "color2": "green", "color3": "yellow",
    "color4": "blue", "color5": "magenta", "color6": "cyan", "color7": "foreground",
    "color8": "muted", "color9": "bright_red", "color10": "bright_green",
    "color11": "bright_yellow", "color12": "bright_blue", "color13": "bright_magenta",
    "color14": "bright_cyan", "color15": "bright_foreground",
}
_SHORT = {
    "background": "bg", "dark_background": "dark_bg", "darker_background": "darker_bg",
    "lighter_background": "lighter_bg", "foreground": "fg", "dark_foreground": "dark_fg",
    "light_foreground": "light_fg", "bright_foreground": "bright_fg",
}
_BRIGHT_FROM = {
    "bright_red": "red", "bright_yellow": "yellow", "bright_green": "green",
    "bright_cyan": "cyan", "bright_blue": "blue", "bright_magenta": "magenta",
}


# Omarchy's default theme (the global region's `default/regions/global/theme`),
# answered when there is no live desktop theme to read. Same keys as Tokyo
# Night's colors.toml, run through `_resolve` like any palette on disk.
FALLBACK_NAME = "tokyo-night"
_FALLBACK_RAW = {
    "mode": "dark",
    "accent": "#7aa2f7", "selection": "#292e42", "muted": "#414868",
    "background": "#1a1b26", "dark_background": "#13141c",
    "darker_background": "#0e0e14", "lighter_background": "#24283b",
    "foreground": "#a9b1d6", "dark_foreground": "#565f89",
    "light_foreground": "#b4bee6", "bright_foreground": "#c0caf5",
    "red": "#f7768e", "yellow": "#e0af68", "orange": "#eb927b",
    "green": "#9ece6a", "cyan": "#449dab", "blue": "#7aa2f7",
    "magenta": "#ad8ee6", "brown": "#75493d",
    "bright_red": "#ff7a93", "bright_yellow": "#ff9e64",
    "bright_green": "#b9f27c", "bright_cyan": "#0db9d7",
    "bright_blue": "#7da6ff", "bright_magenta": "#bb9af7",
}


def theme_dir() -> Path:
    return Path.home() / ".local" / "state" / "omarchy" / "current"


def mix(start: str, end: str, amount: float) -> str:
    """`start` moved `amount` (0..1) of the way toward `end`, as #rrggbb."""
    a, b = start.lstrip("#"), end.lstrip("#")
    out = "".join(
        f"{round(int(a[i:i + 2], 16) * (1 - amount) + int(b[i:i + 2], 16) * amount):02x}"
        for i in (0, 2, 4)
    )
    return "#" + out


def _resolve(raw: dict[str, str], light_marker: bool) -> dict[str, str]:
    c = dict(raw)

    def alias(key: str, fallback: str) -> None:
        if not c.get(key) and c.get(fallback):
            c[key] = c[fallback]

    for key, short in _SHORT.items():
        alias(key, short)
    alias("background", "color0")
    alias("foreground", "color7")
    if c.get("background"):
        c["color0"] = c["background"]
    if c.get("foreground"):
        c["color7"] = c["foreground"]
    for key, n in (("red", "color1"), ("green", "color2"), ("yellow", "color3"),
                   ("blue", "color4"), ("magenta", "color5"), ("cyan", "color6"),
                   ("bright_red", "color9"), ("bright_green", "color10"),
                   ("bright_yellow", "color11"), ("bright_blue", "color12"),
                   ("bright_magenta", "color13"), ("bright_cyan", "color14")):
        alias(key, n)
    alias("magenta", "purple")
    alias("bright_magenta", "bright_purple")
    if not (c.get("background") and c.get("foreground")):
        return c

    c.setdefault("light_foreground", c.get("color7") or c["foreground"])
    c.setdefault("bright_foreground", c.get("color15") or c["foreground"])
    c.setdefault("lighter_background", c.get("color0") or c["background"])
    c.setdefault("dark_foreground", c.get("color8") or c["foreground"])
    c.setdefault("muted", c.get("color8") or c["dark_foreground"])
    c.setdefault("selection", c.get("selection_background") or c.get("color8") or c["background"])
    c.setdefault("orange", c.get("yellow") or c["foreground"])
    c.setdefault("dark_background", mix(c["background"], "#000000", 0.25))
    c.setdefault("darker_background", mix(c["background"], "#000000", 0.5))
    for bright, base in _BRIGHT_FROM.items():
        if not c.get(bright) and c.get(base):
            c[bright] = mix(c[base], "#ffffff", 0.2)
    for n, name in _ANSI.items():
        alias(n, name)
    alias("accent", "color4")
    c.setdefault("accent", c["foreground"])
    c.setdefault("cursor", c["bright_foreground"])

    if c.get("mode") not in ("light", "dark"):
        c["mode"] = c.get("theme_type", "")
    if c["mode"] not in ("light", "dark"):
        if light_marker:
            c["mode"] = "light"
        else:
            r, g, b = (int(c["background"][i:i + 2], 16) for i in (1, 3, 5))
            c["mode"] = "light" if r + g + b > 382 else "dark"
    return c


def _from_tool(tool: str, colors_file: Path) -> dict[str, str] | None:
    try:
        done = subprocess.run(
            [tool, "--file", str(colors_file), "--all"],
            capture_output=True, text=True, encoding="utf-8", timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if done.returncode != 0:
        return None
    out: dict[str, str] = {}
    for line in done.stdout.splitlines():
        key, _, value = line.partition("\t")
        if key and value:
            out[key] = value
    return out


def _read_text(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def read_theme() -> dict | None:
    """`{name, generation, watch_path, mode, colors}` for the current theme, else None.

    `colors` holds only #rrggbb values; `mode` is "light" or "dark"."""
    cur = theme_dir()
    colors_file = cur / "theme" / "colors.toml"
    try:
        parsed = tomllib.loads(colors_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None

    raw = {
        k: v.strip()
        for k, v in parsed.items()
        if isinstance(v, str) and (_HEX.match(v.strip()) or k in ("mode", "theme_type"))
    }
    light_marker = (cur / "theme" / "light.mode").exists()
    resolved: dict[str, str] | None = None
    tool = shutil.which("omarchy-theme-color")
    if tool:
        resolved = _from_tool(tool, colors_file)
        if resolved is not None and resolved.get("mode") not in ("light", "dark"):
            # The tool printed colours but no usable mode: take the file's own
            # mode keys, then the light marker, then the background's luminance.
            resolved = _resolve({**raw, **resolved}, light_marker)
    if resolved is None:
        resolved = _resolve(raw, light_marker)

    mode = resolved.get("mode") or resolved.get("theme_type")
    colors = {k: v for k, v in resolved.items() if _HEX.match(v)}
    if mode not in ("light", "dark") or not (colors.get("background") and colors.get("foreground")):
        return None
    return {
        "name": _read_text(cur / "theme.name"),
        "generation": _read_text(cur / "theme.generation"),
        "watch_path": str(cur / "theme.generation"),
        "mode": mode,
        "colors": colors,
    }


def fallback_theme() -> dict:
    """The bundled default theme, in `read_theme()`'s shape.

    Nothing changes it, so `generation` is the theme's name and there is no
    file to watch (`watch_path` is None)."""
    colors = {k: v for k, v in _resolve(_FALLBACK_RAW, False).items() if _HEX.match(v)}
    return {
        "name": FALLBACK_NAME,
        "generation": FALLBACK_NAME,
        "watch_path": None,
        "mode": "dark",
        "colors": colors,
    }
