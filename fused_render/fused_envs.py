"""Named on-prem Fused deployments: the `[envs.<key>]` tables of fused's own
settings file (`~/.fused/settings.toml`).

A deployment's KEY is its environment id everywhere fused-render keeps one:
`FUSED_ENV=<key>` for every CLI run (the fused SDK resolves the key to the
table's `base_url` and `[auth]`), the clone folder `~/Fused/canvas/<key>/`,
the route `/canvases/<key>/<name>`, the `workbench_envs_enabled` preference,
the embed proxy. The built-in environments (`unstable`, `staging`, `prod`)
are not deployments and never come from here. `custom` is: before named
deployments it was the settings file's TOP level, reached with FUSED_ENV
unset, and fused-render copies that top level into `[envs.custom]` once
(canvases.name_custom_once) — from then on it is an ordinary deployment that
happens to keep its old key, so its clones, chats and links never move.
Until that copy exists (`custom_named` False) `custom` still means the top
level.

    [envs.acme]
    label = "Acme Corp"
    base_url = "https://acme.example.com"      # bare host: "/server/v1" added
    [envs.acme.auth]                           # fused's AuthOptions fields
    client_id = "..."                          # credentials_path defaults to
                                               # ~/.fused/credentials-acme
    [envs.acme.render]
    canvases_embed_proxy_enabled = true        # absent = on

Standard library only, and no import of anything else in `fused_render`:
`_canvas_push.py` (on the startup path of every `fused` command) imports it.
Every function takes the parsed settings dict so a caller with its own reader
(canvases.py's, which tests repoint) decides which file that is; `settings`
None reads fused's own files here. A table that breaks a rule is still
listed — with its `problem` — so the person sees why it is unusable; it is
never a usable env.
"""
from __future__ import annotations

import dataclasses
import json
import os
import re
import tomllib
import urllib.parse

# The key rule, identical in the fused SDK (`_options.valid_env_key`): a
# lowercase slug that starts with a letter, so it is never a dev PR number,
# and none of the names fused or fused-render already give a meaning.
KEY_RE = re.compile(r"^[a-z][a-z0-9-]{1,30}$")
RESERVED_KEYS = frozenset({"prod", "unstable", "stg", "staging", "dev"})
# The legacy env's key: the settings file's top level until a `[envs.custom]`
# table takes over (`custom_named`).
CUSTOM_KEY = "custom"

# fused's settings files, in its load order (fused `_options.py`).
SETTINGS_FILES = ("~/.fused/settings.toml", "~/.fused/settings.json")

# fused's hosted API URLs whose web origin is not their own origin
# (fused `Options.base_web_url`).
_API_WEB_URLS = {
    "https://staging.fused.io/server/v1": "https://staging.fused.io",
    "https://unstable.fused.io/server/v1": "https://unstable.fused.io",
    "http://localhost:8783/v1": "http://localhost:3000",
}


@dataclasses.dataclass(frozen=True)
class Deployment:
    key: str
    label: str
    api_url: str          # the API base_url ("" when missing or invalid)
    web_url: str          # the workbench origin ("" when api_url is "")
    credentials_path: str  # expanded
    embed_proxy: bool
    problem: str | None   # why the table is unusable; None = usable

    @property
    def usable(self) -> bool:
        return self.problem is None


def read_settings(files: tuple[str, ...] | None = None) -> dict:
    """The first of `files` (default SETTINGS_FILES, read at call time so
    the tests can repoint it) that parses, as fused loads it, or {}."""
    for raw in SETTINGS_FILES if files is None else files:
        path = os.path.expanduser(raw)
        try:
            with open(path, "rb") as fh:
                data = tomllib.load(fh) if path.endswith(".toml") else json.load(fh)
        except (OSError, ValueError):
            continue
        return data if isinstance(data, dict) else {}
    return {}


def valid_key(key: object) -> bool:
    return isinstance(key, str) and bool(KEY_RE.match(key)) and key not in RESERVED_KEYS


def key_problem(key: object) -> str | None:
    """Why `key` cannot name a deployment, or None."""
    if not isinstance(key, str) or not KEY_RE.match(key):
        return ("a key is 2–31 lowercase letters, digits or dashes, "
                "starting with a letter")
    if key in RESERVED_KEYS:
        return f"'{key}' is reserved"
    return None


def normalize_api_url(url: object) -> str | None:
    """fused's rule for a deployment URL (`fused.env(url)`): a bare host gets
    the `/server/v1` API path, a URL with a path keeps it; trailing slash
    dropped. None when it is not an http(s) URL with a host."""
    if not isinstance(url, str) or not url.strip():
        return None
    try:
        parts = urllib.parse.urlparse(url.strip())
        parts.port  # noqa: B018 — raises on a bad port
    except ValueError:
        return None
    if parts.scheme not in ("http", "https") or not parts.netloc:
        return None
    path = parts.path.rstrip("/") or "/server/v1"
    return f"{parts.scheme}://{parts.netloc}{path}"


def web_url_for(api_url: str) -> str:
    """The workbench origin for an API base_url, by fused's rule."""
    known = _API_WEB_URLS.get(api_url)
    if known:
        return known
    parts = urllib.parse.urlparse(api_url)
    return f"{parts.scheme}://{parts.netloc}"


def host_of(url: str) -> str:
    try:
        return urllib.parse.urlparse(url).hostname or ""
    except ValueError:
        return ""


def _tables(settings: dict) -> dict:
    envs = settings.get("envs")
    return envs if isinstance(envs, dict) else {}


def deployments(settings: dict | None = None) -> list[Deployment]:
    """Every `[envs]` table in file order, usable or not. Two keys may name the
    same deployment (two accounts, or `custom` copied next to a table that
    already points there)."""
    if settings is None:
        settings = read_settings()
    out: list[Deployment] = []
    for key, table in _tables(settings).items():
        problem = key_problem(key)
        if not isinstance(table, dict):
            table = {}
            problem = problem or "not a table"
        label = table.get("label")
        label = label.strip() if isinstance(label, str) and label.strip() else str(key)
        api = normalize_api_url(table.get("base_url"))
        if api is None:
            problem = problem or ("base_url is missing" if not table.get("base_url")
                                  else "base_url is not an http(s) URL")
        auth = table.get("auth") if isinstance(table.get("auth"), dict) else {}
        creds = auth.get("credentials_path")
        if not (isinstance(creds, str) and creds.strip()):
            creds = f"~/.fused/credentials-{key}"
        render = table.get("render") if isinstance(table.get("render"), dict) else {}
        proxy = render.get("canvases_embed_proxy_enabled")
        out.append(Deployment(
            key=str(key), label=label, api_url=api or "",
            web_url=web_url_for(api) if api else "",
            credentials_path=os.path.expanduser(creds),
            embed_proxy=proxy if isinstance(proxy, bool) else True,
            problem=problem))
    return out


def deployment(key: str, settings: dict | None = None) -> Deployment | None:
    """The table named `key` (usable or not), or None."""
    if not isinstance(key, str) or key in RESERVED_KEYS:
        return None
    for dep in deployments(settings):
        if dep.key == key:
            return dep
    return None


def usable_keys(settings: dict | None = None) -> tuple[str, ...]:
    return tuple(d.key for d in deployments(settings) if d.usable)


def custom_named(settings: dict | None = None) -> bool:
    """Whether `custom` is an ordinary deployment (a `[envs.custom]` table,
    usable or not) rather than the settings file's top level."""
    return CUSTOM_KEY in all_keys(settings)


def all_keys(settings: dict | None = None) -> tuple[str, ...]:
    """Every table key that COULD be an env id (valid slug, not reserved),
    usable or not: what a route, a clone folder or a preference may name."""
    return tuple(d.key for d in deployments(settings) if valid_key(d.key))


# Chip colours: a stable hue per key, so the same deployment wears the same
# colour on every surface and two deployments rarely share one.
def hue_for(key: str) -> int:
    h = 0
    for ch in key:
        h = (h * 31 + ord(ch)) % 360
    return h


def chip_for(label: str, key: str) -> str:
    """One or two capital letters: the label's first two words' initials,
    else the first two letters of its one word, else of the key."""
    words = [w for w in re.split(r"[^A-Za-z0-9]+", label) if w]
    if len(words) >= 2:
        return (words[0][0] + words[1][0]).upper()
    word = words[0] if words else key
    return word[:2].upper()
