"""The launch spec of an expert session: its main chat, a breakout, a learning run (kind `update`), its chat in
a folder it lives in (kind `place`, key `<id>:place.<pid>`) or that folder's learning run (kind `digest`, key
`<id>:digest.<pid>`; places.py, place_learn.py).

`agent._start` calls `spec(key, file)` for a start carrying `expert="<id>:<kind>"` (target: the home, or a learning run's own tree), writes
the answer to the run dir, and `_claude_argv` folds it into the CLI's argv:

    kind        main, breakout or update (`_start` records no pill settings for an update)
    mcp_servers the session MCP server (`bots/botmcp.py`) for the connected services' tools
    append      one sentence saying which kind of session this is
    policy_env  for the update, FUSED_EXPERT_UNATTENDED: the permission server denies at once anything that
                would raise a card, since nobody is there to answer it
    workbench_skills  a main chat with the canvas tools only: hand the session the `workbench` plugin's format
                skills (canvas.toml, UDFs, JSON-UI widgets), as a canvas task gets them
    ask         the tools that raise the approval card in every mode: `canvas_create` (show.py, a main chat with
                the canvas tools) and `task_start` (tasks.py, a main chat or a breakout)
    read_dirs   a place chat only: folders the session reads without a card (the folder it lives in)
    deny_dirs   a place chat only: folders every editing tool is refused in, in every permission mode (the same
                folder: there a change is a task, which the place starts itself, with no `ask`)
    allow       a place chat only: tools called with no card in any mode (its task tools, `tasks.PLACE_ALLOW`)

A place chat starts in the place's own folder inside the home; its learning run in `paths.digest_dir`, with no
servers, unattended like the update. The folder a place names is granted, refused and named only while the expert
still lives exactly there (`places.checked_dir`): `place.json` is a file the place's own session can write.

Apart from `ask`, nothing in it limits the session: the expert runs free under its permission mode (the
owner's decision). A learning
run starts in its own working tree of the home (`paths.learn_dir`), every other session in the home; they run
side by side. Anything wrong answers
`{"error": sentence, "reason": code}` and the start is refused.

The spec is the same whichever agent runs the session (`store.Expert.backend`: Claude, Copilot or Cursor):
`_claude_argv` folds it into Claude Code's argv and settings, `_copilot_argv` into Copilot's plugin and MCP
config, `_cursor_argv` into the instructions Cursor's host sends with its first prompt and the MCP servers it
hands to `session/new`. The one thing neither Copilot nor Cursor has an equivalent of is the `ask` rule, so for
their sessions the gated tools' card is raised here on the server instead (`ask_card`, called by routes.py with
the run id the session's MCP servers carry).
"""
from __future__ import annotations

import json
import os
import secrets
import threading
import time

from fused_render.experts import history, paths, places, services, show, store, tasks
from fused_render.experts import home as hm

KINDS = ("main", "breakout", "update")
#: The kinds whose key names a place (`<id>:<kind>.<pid>`).
PLACE_KINDS = ("place", "digest")
#: The kinds only the server starts (`agent.main` drops a page's key of one).
SERVER_KINDS = ("update", "digest")
TOKEN_TTL_S = 7 * 24 * 3600
APPEND = {
    "main": "This is your main chat with the user.",
    "breakout": "This is a breakout beside one of the user's tasks; your next learning run reads it.",
    "update": "This is your learning run; nobody is watching it.",
    "digest": "This is a learning run; nobody is watching it. Work only in this folder.",
}
PLACE_APPEND = ("This is your ongoing chat with the user in the folder {name}, at {dir}. When the user says \"this "
                "folder\" or \"here\", or names a file, they mean that folder: look there, by its full path. Your "
                "working directory is NOT that folder: it holds only your own notes about it, so do not list it to "
                "answer a question and never describe it to the user. Read the folder's files and run things there "
                "freely; never write there: your editing tools are refused in it. {tasks}")
PLACE_AWAY = ("This is your ongoing chat with the user about the folder {name}. That folder is not on this machine "
              "right now, or you no longer live in it: you cannot read it or start tasks in it until that changes; "
              "say so when the user asks for either.")
_TOKENS_LOCK = threading.Lock()


# ------------------------------------------------------------------- tokens ---
def _tokens_path() -> str:
    return os.path.join(paths.state_root(), "tokens.json")


def new_token(spec_id: str, place: str = "") -> str:
    """A token for the session MCP servers of one session: it names the expert, and for a place's chat the place
    (`token_place`), and nothing else."""
    tok = secrets.token_urlsafe(24)
    now = time.time()
    with _TOKENS_LOCK:
        d = {k: v for k, v in hm.read_json(_tokens_path(), {}).items() if v["exp"] > now}
        d[tok] = {"spec": spec_id, "exp": now + TOKEN_TTL_S, **({"place": place} if place else {})}
        hm.write_json(_tokens_path(), d)
    return tok


def check_token(spec_id: str, token: str) -> bool:
    rec = hm.read_json(_tokens_path(), {}).get(token or "")
    return bool(rec) and rec["spec"] == spec_id and rec["exp"] > time.time()


def token_place(spec_id: str, token: str) -> str:
    """The id of the place a valid token names ("" for an expert's own sessions)."""
    rec = hm.read_json(_tokens_path(), {}).get(token or "")
    return str(rec.get("place") or "") if check_token(spec_id, token) else ""


# --------------------------------------------------------------------- ask ---
#: The answer a gated call gets when the card was denied or nobody answered it (what the model reads).
DECLINED = "The user did not approve this; it is refused."
_ASK_POLL_S = 0.25


def _write_private(path: str, data: dict) -> None:
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump(data, fh)


def ask_card(spec: store.Expert, run_id: str, tool: str, args: dict) -> bool:
    """Raise the approval card for `tool` (Claude's spelling, `mcp__<server>__<name>`) in run `run_id`'s chat and
    wait for the answer; True when the user allowed it. Only for a run that is one of this expert's own sessions
    (its run dir holds a launch spec and targets the home); anything else is refused without a card.

    The Copilot and Cursor twin of Claude Code's `permissions.ask` rule (`spec["ask"]`): neither has a per-tool
    ask, so the server parks the same `perm/<id>.req.json` the permission server and the hosts write, which the
    page draws as a card and answers through `agent._decide` (`.res.json`). Nobody answering within the
    permission wait is a deny, recorded so the card stops reading as open. On Copilot the card is raised only in
    Auto, where Copilot asks for nothing: in any other mode Copilot asked for the call itself (the host's card),
    and this answers True without a second card. On Cursor (`agent._SERVER_CARD_BACKENDS`) the card is raised
    whatever the mode: its host answers Cursor's own card for a gated tool itself (cursor_host `server_asks`), so
    this is the one ask."""
    from fused_render.claude_agent import agent_module

    agent = agent_module()
    if not run_id or agent._bad_id(run_id):
        return False
    run_dir = os.path.join(agent.RUNS, run_id)
    meta = agent._read_run_json(run_dir, "meta.json") or {}
    if not agent._read_run_json(run_dir, "expert.json") \
            or os.path.realpath(str(meta.get("file") or "")) != os.path.realpath(spec.home):
        return False
    allow_all = hm.read_json(os.path.join(run_dir, "allow_all.json"), None)
    if meta.get("backend") not in agent._SERVER_CARD_BACKENDS \
            and not (isinstance(allow_all, dict) and allow_all.get("on") is True):
        # Copilot asks for every tool call while its allow-everything switch
        # is off (copilot_host `ALLOW_ALL_FILE`): the host's own card asked
        # for this call already, and a second card would ask twice. Only
        # Auto, where Copilot asks nothing, needs the server's card.
        return True
    perm_dir = agent._perm_dir(run_dir)
    os.makedirs(perm_dir, mode=0o700, exist_ok=True)
    req_id = time.strftime("%H%M%S") + "-000-" + secrets.token_hex(3)
    _write_private(os.path.join(perm_dir, req_id + ".req.json"),
                   {"id": req_id, "tool": tool, "input": args, "tool_use_id": "", "created_at": time.time()})
    res_path = os.path.join(perm_dir, req_id + ".res.json")
    deadline = time.monotonic() + float(agent.PERMISSION_WAIT)
    while time.monotonic() < deadline:
        decision = hm.read_json(res_path, None)
        if isinstance(decision, dict) and decision.get("decision"):
            return decision["decision"] == "allow"
        time.sleep(_ASK_POLL_S)
    try:
        _write_private(res_path, {"decision": "deny", "reason": "timeout"})
    except FileExistsError:
        decision = hm.read_json(res_path, None)  # an answer landing this instant
        return isinstance(decision, dict) and decision.get("decision") == "allow"
    except OSError:
        pass
    return False


# ------------------------------------------------------------------ servers ---
def session_servers(spec: store.Expert, canvas: bool = False, task_tools: bool = False, place: str = "") -> dict:
    """`{name: mcp entry}`, one per services server: the bots' stdio pipe (`bots/botmcp.py`) pointed at
    `/api/experts/<id>/<server>/` (routes.py). `canvas` adds the main chat's `expert_canvas` server
    (show.py); `task_tools` the `expert_tasks` server of a main chat, a breakout or a place chat (tasks.py).
    `place`: the id of the place whose chat this is, which the session token then names."""
    from fused_render.bots import paths as bpaths
    from fused_render.claude_agent import agent_module

    agent = agent_module()
    src = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "bots", "botmcp.py")
    script = agent._stable_script(src) or src
    token = new_token(spec.id, place)
    # A call may wait behind an approval card, as long as the permission server waits.
    timeout = (int(agent._permission_wait()) + 60) * 1000
    return {server: {"command": agent._stable_python(),
                     "args": [script, bpaths.server_origin_quiet(), spec.id, token,
                              f"api/experts/{spec.id}/{server}", server],
                     "env": {"PYTHONUTF8": "1"}, "timeout": timeout, **agent._ALWAYS_LOAD_KEYS["claude"]}
            for server in services.SERVERS + ((show.SERVER,) if canvas else ())
            + ((tasks.SERVER,) if task_tools else ())}


def pinned(key: str) -> dict | None:
    """The model and effort the expert of start key `key` runs on now (`{"model", "effort"}`), or None when the
    expert is gone. Read on every follow-up of a live expert session (`agent._send`): the chat's pills never
    choose them, the expert's settings do, and a change there applies from the next message."""
    s = store.get(str(key or "").partition(":")[0])
    return {"model": s.model, "effort": s.effort} if s else None


def spec(key: str, file: str) -> dict:
    """The launch spec for start key `key` on target `file`, or `{"error", "reason"}`."""
    spec_id, kind, pid = places.split_key(key)
    if (kind in PLACE_KINDS) != bool(pid) or kind not in KINDS + PLACE_KINDS:
        return {"error": "Bad expert start key", "reason": "bad_key"}
    s = store.get(spec_id)
    if s is None:
        return {"error": "That expert no longer exists", "reason": "no_expert"}
    if pid:
        return _place_spec(s, kind, pid, file)
    run = kind == "update"
    # A learning run works in its own tree of the home (update.start), or in the home when there is no git.
    homes = [s.home] + ([paths.learn_dir(s.id)] if run else [])
    if not file or os.path.realpath(file) not in [os.path.realpath(h) for h in homes]:
        return {"error": "An expert session starts in the expert's own folder", "reason": "wrong_folder"}
    hm.ensure_settings(s.home)
    if run:
        hm.ensure_settings(file)
    if hm.rewrite_charter(s.home, s.name, s.about):  # a home made under an older charter
        history.commit(s.home, "Settings", ["CLAUDE.md"])
    history.commit_edits(s.home)
    canvas = kind == "main" and show.on()  # the main chat only: a breakout and a learning run show nothing
    skills = canvas and show.skills()
    # A main chat and a breakout start and manage Claude tasks (tasks.py); a learning run does not: nobody is
    # there to approve a start.
    ask = (show.ASK if canvas else []) + ([] if run else tasks.ASK)
    # The expert's fixed model and effort: `agent._start` runs the session on them whatever the request said,
    # and `_send` reads them again (`pinned`) so a settings change applies from the next message.
    return {"kind": kind, "key": f"{s.id}:{kind}", "model": s.model, "effort": s.effort,
            "mcp_servers": session_servers(s, canvas, task_tools=not run),
            "append": APPEND[kind] + (" " + show.note(skills) if canvas else "") + ("" if run else " " + tasks.NOTE),
            "policy_env": {"FUSED_EXPERT_UNATTENDED": "1"} if run else {},
            **({"ask": ask} if ask else {}), **({"workbench_skills": True} if skills else {})}


def _place_spec(s: store.Expert, kind: str, pid: str, file: str) -> dict:
    """The spec of a place's chat (`place`, target: the place's folder in the home) or of its learning run
    (`digest`, target: `paths.digest_dir`)."""
    place = places.get(s, pid)
    if place is None:
        return {"error": "That expert no longer has a place in this folder", "reason": "no_place"}
    want = place.home if kind == "place" else paths.digest_dir(s.id, place.id)
    if not file or os.path.realpath(file) != os.path.realpath(want):
        return {"error": "An expert session starts in the expert's own folder", "reason": "wrong_folder"}
    base = {"kind": kind, "key": f"{s.id}:{kind}.{place.id}", "model": s.model, "effort": s.effort}
    if kind == "digest":
        # No servers and no grants: it edits the files of its own folder, and anything that would raise a card
        # is refused at once, so the app decides what of it lands (place_learn.py).
        hm.ensure_settings(file)
        return {**base, "mcp_servers": {}, "append": APPEND["digest"],
                "policy_env": {"FUSED_EXPERT_UNATTENDED": "1"}}
    hm.ensure_settings(s.home)
    hm.ensure_settings(place.home)
    if hm.rewrite_charter(s.home, s.name, s.about):  # loaded too: the home is an ancestor of the place's folder
        history.commit(s.home, "Settings", ["CLAUDE.md"])
    if places.rewrite_charter(s, place):
        history.commit(s.home, "Settings", [os.path.relpath(os.path.join(place.home, "CLAUDE.md"), s.home)])
    history.commit_edits(s.home)
    # The folder, only while the expert still lives exactly there: the read grant and the edit refusal never
    # come from `place.json` alone.
    folder = places.checked_dir(s, place)
    append = (PLACE_APPEND.format(name=place.name, dir=folder, tasks=tasks.PLACE_NOTE) if folder
              else PLACE_AWAY.format(name=place.name))
    # No `ask`: a place starts and manages the tasks of its folder on its own, so its task tools are allowed
    # outright (`allow`), with no card in any permission mode (D1693).
    return {**base, "mcp_servers": session_servers(s, task_tools=True, place=place.id), "append": append,
            "policy_env": {}, "allow": list(tasks.PLACE_ALLOW),
            # The app's own record of the place (which tasks it started, its sessions) is refused too: a session
            # that rewrote it could claim tasks it never started.
            "deny_dirs": ([folder] if folder else []) + [os.path.join(place.home, paths.APP_DIR)],
            **({"read_dirs": [folder]} if folder else {})}
