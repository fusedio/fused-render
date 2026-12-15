"""`POST /api/browser-tabs/agent/tool`: the task sessions' door to the browser-tab tools (browser_tabs/tools.py).

The per-run permission server (claude_agent/permission_server.py, its `browser_*` tools) posts

    {run_id, token, name, args, approval?}   with X-Fused: 1

and gets back an MCP tool result `{content, isError}`, or `{ask: card}` when the action is risky and needs the
user's yes. The permission server then raises its ordinary approval card in that run's chat (the card's tool
is `mcp__fused_render__<name>`, its input the card: site, action, why, tab) and, on an allow, posts the same
call again with `approval: <that card's request id>`.

Who is calling: `token` must equal the secret `agent._write_mcp_config` minted for run `run_id` (the run dir's
`browser.json`, written 0600), so a run id alone names no task. The agent is then `{"kind": "task", "id": <the
run's session id>}` (`experts.tools.caller`), the id grants name (`*` covers every task).

An approval is not taken on the caller's word either: the request id must name a card in THAT run's `perm/`
whose tool is this tool and whose input is exactly the card the action computes now, answered "allow" (the
`.res.json` the page writes through `agent._decide`), and each card allows one call: spending it creates
`<request id>.spent` next to the answer (O_EXCL, so two concurrent calls cannot both spend it), which survives a
restart of the server. The permission server and the transcript list only `*.req.json`, so the marker changes
nothing else. A card that no longer matches (the page changed in between) asks again.

Behind the `browser_tabs_enabled` preference like everything under `/api/browser-tabs`: 404 while it is off.
"""
from __future__ import annotations

import hmac
import json
import os
import re

from fastapi import APIRouter, Body, Header

from fused_render.browser_tabs import tools
from fused_render.browser_tabs.tabs import AGENT_ID_RE
from fused_render.server.common import _error, _require_fused

router = APIRouter()

_REQ_ID_RE = re.compile(r"[0-9]{6}-[0-9]{3,}-[0-9a-f]{6}")
SPENT_SUFFIX = ".spent"


def _agent_module():
    from fused_render.claude_agent import agent_module

    return agent_module()


def task_agent(run_id, token) -> dict | None:
    """`{"kind": "task", "id": …}` for the run whose browser secret `token` is, else None."""
    agent = _agent_module()
    if not isinstance(run_id, str) or agent._bad_id(run_id) or not isinstance(token, str) or not token:
        return None
    data = agent._read_run_json(os.path.join(agent.RUNS, run_id), agent._BROWSER_TOKEN_FILE) or {}
    stored = data.get("token")
    if not isinstance(stored, str) or len(stored) < 32 or not hmac.compare_digest(stored.encode(), token.encode()):
        return None
    from fused_render.experts.tools import caller

    sid = caller(run_id).get("session_id") or run_id
    if not AGENT_ID_RE.fullmatch(sid):
        return None
    return {"kind": "task", "id": sid}


def _read(path: str):
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def card_answer(run_id: str, req_id, name: str, card: dict):
    """True when request `req_id` of run `run_id` is an allowed, unspent card for exactly this call; False when
    the user denied it; raises NeedsApproval (ask again) when it is no such card."""
    agent = _agent_module()
    if not isinstance(req_id, str) or not _REQ_ID_RE.fullmatch(req_id):
        raise tools.NeedsApproval(card)
    perm = agent._perm_dir(os.path.join(agent.RUNS, run_id))
    req = _read(os.path.join(perm, req_id + ".req.json")) or {}
    if req.get("tool") != f"mcp__{agent.PERMISSION_SERVER}__{name}" or req.get("input") != card:
        raise tools.NeedsApproval(card)
    res = _read(os.path.join(perm, req_id + ".res.json")) or {}
    if not res.get("decision"):
        raise tools.NeedsApproval(card)  # not answered: never an allow
    if res["decision"] != "allow":
        return False
    if not _spend(perm, req_id):
        raise tools.NeedsApproval(card)
    return True


def _spend(perm: str, req_id: str) -> bool:
    """Mark request `req_id` spent, on disk; False when it already was (or the mark cannot be written: an allow
    that cannot be spent is not used)."""
    try:
        fd = os.open(os.path.join(perm, req_id + SPENT_SUFFIX), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except OSError:
        return False
    os.close(fd)
    return True


def _enabled() -> bool:
    return tools._enabled()


@router.post("/api/browser-tabs/agent/tool")
def browser_agent_tool(body=Body(None), x_fused: str | None = Header(None)):
    if not _enabled():
        return _error("Browser tabs are turned off", 404)
    if (bad := _require_fused(x_fused)) is not None:
        return bad
    body = body if isinstance(body, dict) else {}
    run_id = body.get("run_id")
    who = task_agent(run_id, body.get("token"))
    if who is None:
        return _error("this run may not use the browser tools (bad run id or token)", 403)
    name = str(body.get("name") or "")
    approval = body.get("approval")

    def approve(card: dict):
        if not approval:
            raise tools.NeedsApproval(card)
        return card_answer(run_id, approval, name, card)

    try:
        return tools.handle(who, name, body.get("args"), approve=approve)
    except tools.NeedsApproval as e:
        return {"ask": e.card}
