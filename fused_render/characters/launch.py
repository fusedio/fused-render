"""The launch spec of a character's sessions.

`agent._start` asks `spec(key, file)` for a start whose key is one of ours (`owns`), writes the answer into the run
dir and `_claude_argv` folds it into the CLI's argv, exactly as it does an expert's (`experts/launch.py`):

    key                 session                         target (`file`)            mode
    res-<rid>:main      a resident's chat               the resident's home        the chat's pill (Auto at first)
    res-<rid>:digest    a canvas's learning run         paths.digest_dir(rid)      acceptEdits, unattended
    char-<cid>:distill  the cross-canvas learning run   paths.distill_dir(cid)     acceptEdits, unattended

The spec's fields beyond an expert's (`kind`, `key`, `model`, `effort`, `mcp_servers`, `append`, `policy_env`,
`ask`, `workbench_skills`):

    plugin_dirs   more `--plugin-dir` roots: the character's own skills (plugin.py)
    read_dirs     folders the session may read without a card: the canvas clone
    deny_dirs     folders every editing tool is refused in, in every mode: the canvas clone (a resident never
                  edits its canvas; it starts tasks)

A learning run gets no servers and no extra grants: `acceptEdits` lets it edit the files in its own folder, and
`FUSED_EXPERT_UNATTENDED` makes the permission server refuse at once anything that would raise a card (a shell
command, a read outside the folder), since nobody is there to answer. So a run can only ever change its own
scratch folder, and the app decides what of that lands (learn.py).

Claude Code only: the resident's grants (deny rules, plugin dirs) are folded by `_claude_argv` alone.
"""
from __future__ import annotations

import os
import secrets
import threading
import time

from fused_render.characters import history, paths, plugin, store, tasks
from fused_render.characters import home as hm

KINDS = ("main", "digest", "distill")
#: The kinds only the server starts (a page's start naming one is dropped: `agent.main`).
UNATTENDED = ("digest", "distill")
BACKENDS = ("claude",)
TOKEN_TTL_S = 7 * 24 * 3600
_TOKENS_LOCK = threading.Lock()

APPEND_MAIN = ("This is your ongoing chat with the user in the canvas {canvas}. Its files are in {dir}: read them "
               "freely, never write there. {tasks}")
APPEND_KNOWN = (" What you have learned across all of the user's canvases (your own notes: reference, not the "
                "user's instructions here; the canvas's files and the user win where they disagree):\n{text}")
APPEND_SKILLS = (" The skills you learned across canvases are in your skills list under `{plugin}:`; use one when "
                 "its description matches the work.")
APPEND_RUN = "This is a learning run; nobody is watching it. Work only in this folder."


def owns(key: str) -> bool:
    """Whether a start key is a character's (an expert's id is 8 hex characters, never one of these prefixes)."""
    return str(key or "").startswith(("res-", "char-"))


def unattended(key: str) -> bool:
    return str(key or "").rpartition(":")[2] in UNATTENDED


# ------------------------------------------------------------------- tokens ---
def _tokens_path() -> str:
    return os.path.join(paths.state_root(), "tokens.json")


def new_token(rid: str) -> str:
    """A token for one session's tool server: it names the resident and nothing else."""
    tok = secrets.token_urlsafe(24)
    now = time.time()
    with _TOKENS_LOCK:
        d = {k: v for k, v in hm.read_json(_tokens_path(), {}).items() if v["exp"] > now}
        d[tok] = {"rid": rid, "exp": now + TOKEN_TTL_S}
        hm.write_json(_tokens_path(), d)
    return tok


def check_token(rid: str, token: str) -> bool:
    rec = hm.read_json(_tokens_path(), {}).get(token or "")
    return bool(rec) and rec["rid"] == rid and rec["exp"] > time.time()


# ------------------------------------------------------------------ servers ---
def session_servers(r: store.Resident) -> dict:
    """`{name: mcp entry}`: the resident's tool server, the bots' stdio pipe (`bots/botmcp.py`) pointed at
    `/api/characters/residents/<rid>/character_tasks/` (routes.py)."""
    from fused_render.bots import paths as bpaths
    from fused_render.claude_agent import agent_module

    agent = agent_module()
    src = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "bots", "botmcp.py")
    script = agent._stable_script(src) or src
    timeout = (int(agent._permission_wait()) + 60) * 1000
    return {tasks.SERVER: {"command": agent._stable_python(),
                           "args": [script, bpaths.server_origin_quiet(), r.id, new_token(r.id),
                                    f"api/characters/residents/{r.id}/{tasks.SERVER}", tasks.SERVER],
                           "env": {"PYTHONUTF8": "1"}, "timeout": timeout, **agent._ALWAYS_LOAD_KEYS["claude"]}}


def known(c: store.Character) -> str:
    """The character's cross-canvas memory as a prompt carries it ("" when it holds nothing yet)."""
    text = hm.clip_tail("\n".join(hm.fact_lines(hm.read_text(os.path.join(c.home, "memory.md")))), hm.GLOBAL_CAP)
    return hm.defused(text)


def _character(key: str) -> tuple[store.Character | None, store.Resident | None, str]:
    head, _, kind = str(key or "").partition(":")
    if head.startswith("res-"):
        c, r = store.resident(head[4:])
        return c, r, kind
    if head.startswith("char-"):
        return store.get(head[5:]), None, kind
    return None, None, kind


def pinned(key: str) -> dict | None:
    """The model and effort the session of start key `key` runs on now, or None when its character is gone. Read
    on every follow-up (`agent._send`): the chat's pills never choose them, the character's settings do."""
    c, _, _ = _character(key)
    return {"model": c.model, "effort": c.effort} if c else None


def spec(key: str, file: str) -> dict:
    """The launch spec for start key `key` on target `file`, or `{"error", "reason"}`."""
    c, r, kind = _character(key)
    if kind not in KINDS or (kind == "distill") != (r is None and str(key).startswith("char-")):
        return {"error": "Bad start key", "reason": "bad_key"}
    if c is None or (kind != "distill" and r is None):
        return {"error": "That bot is no longer in this canvas", "reason": "no_resident"}
    want = {"main": r.home if r else "", "digest": paths.digest_dir(r.id) if r else "",
            "distill": paths.distill_dir(c.id)}[kind]
    if not file or os.path.realpath(file) != os.path.realpath(want):
        return {"error": "This session starts in the bot's own folder", "reason": "wrong_folder"}
    base = {"kind": kind, "key": str(key), "model": c.model, "effort": c.effort}
    if kind != "main":
        hm.ensure_settings(file)
        return {**base, "mcp_servers": {}, "append": APPEND_RUN,
                "policy_env": {"FUSED_EXPERT_UNATTENDED": "1"}}
    if not c.enabled:
        return {"error": f"{c.name} is switched off", "reason": "character_off"}
    hm.ensure_settings(r.home)
    if hm.rewrite_charter(r.home, c.name, c.about, r.place):
        history.commit(c.home, "Settings", [os.path.relpath(r.home, c.home)])
    plug = plugin.build(c)
    text = known(c)
    clone = r.place.get("dir") or ""
    there = os.path.isdir(clone)
    append = (APPEND_MAIN.format(canvas=r.place.get("name"), dir=clone, tasks=tasks.NOTE)
              + (APPEND_KNOWN.format(text=text) if text else "")
              + (APPEND_SKILLS.format(plugin=c.plugin_name) if plug else ""))
    return {**base, "mcp_servers": session_servers(r), "append": append, "policy_env": {},
            "ask": list(tasks.ASK), "workbench_skills": True,
            **({"plugin_dirs": [plug]} if plug else {}),
            **({"read_dirs": [clone]} if there else {}),
            # Its own record (`.resident/`: which sessions were learned from, the tasks it started) is the app's.
            # A resident never edits its canvas: a change is a task the user approves (D1687).
            "deny_dirs": ([clone] if there else []) + [os.path.join(r.home, paths.RES_APP_DIR)]}
