"""/api/copilot/* — is GitHub Copilot CLI usable on this machine, and the three
repairs. The twin of routers/claude_health.py (D10), route for route, minus
`doctor` (Copilot has none). Same bodies, same X-Fused rules: reads are bare,
anything that spawns or writes carries the guard.

**A disabled Copilot is never spawned (D17).** With the Preferences switch
off, the health read answers the cached snapshot or null and never measures,
and every POST but `login/cancel` answers 400 with `registry.disabled_error`'s
body — unless it is a health/refresh, install or login sent
`{"even_if_off": true}`, the first-run Agent step's way to set an agent up
before it is switched on (`_gate`). The Preferences row only mounts with
the switch on, so no UI meets the 400.
"""
import logging

from fastapi import APIRouter, Body, Header
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse

from fused_render import copilot_health
from fused_render.agent_backends import registry
from fused_render.server.common import _error, _require_fused

logger = logging.getLogger(__name__)

router = APIRouter()


def _gate(x_fused: str | None, body: dict | None = None):
    """The X-Fused guard, then the D17 switch — the response to answer
    instead, or None to go ahead.

    `{"even_if_off": true}` in the body skips the switch (never the guard):
    the first-run Agent step detects, installs and signs in an agent BEFORE
    anyone turns it on (COPILOT D17: onboarding is not gated), and only a
    READY agent is switched on. Accepted by exactly the routes that step
    needs — health/refresh, install, login; cancel and the status reads are
    ungated already."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    if isinstance(body, dict) and body.get("even_if_off") is True:
        return None
    if not registry.is_enabled("copilot"):
        return JSONResponse(registry.disabled_error("copilot"), status_code=400)
    return None


@router.get("/api/copilot/health")
async def api_copilot_health():
    """The cached snapshot. A read — no guard; threadpool because a cold
    cache measures inline. Disabled: the cache or null, never a measure."""
    if not registry.is_enabled("copilot"):
        cached = copilot_health.cached()
        return copilot_health._public(cached) if cached else None
    return await run_in_threadpool(copilot_health.summary)


@router.post("/api/copilot/health/refresh")
async def api_copilot_health_refresh(body: dict = Body(default=None),
                                 x_fused: str | None = Header(default=None)):
    """Re-probe now, ignoring the cache — "Check again". Guarded: it spawns.

    `{"even_if_off": true}` measures with the switch off too: the first-run
    Agent step must say whether an agent is installed before anyone turns it
    on (`_gate`). Explicit, POST-only and guarded, so the GET above and every
    config read still never spawn."""
    gate = _gate(x_fused, body)
    if gate is not None:
        return gate
    return await run_in_threadpool(copilot_health.summary_refreshed)


@router.post("/api/copilot/install")
async def api_copilot_install(body: dict = Body(default=None),
                              x_fused: str | None = Header(default=None)):
    """Run the install script, or `copilot update`, in the background."""
    gate = _gate(x_fused, body)
    if gate is not None:
        return gate
    from fused_render import copilot_install

    action = (body or {}).get("action", "install")
    try:
        return await run_in_threadpool(copilot_install.start, action)
    except copilot_install.InstallError as e:
        return _error(str(e), status=409)


@router.get("/api/copilot/install")
async def api_copilot_install_status():
    """The current install/update record. A read — no guard, no spawn."""
    from fused_render import copilot_install

    return copilot_install.status()


@router.post("/api/copilot/link-path")
async def api_copilot_link_path(x_fused: str | None = Header(default=None)):
    """Append the PATH line to the user's shell rc — the fix for a CLI the app
    can see and the terminal cannot. Guarded: it writes a shell profile."""
    gate = _gate(x_fused)
    if gate is not None:
        return gate

    def _run():
        result = copilot_health.add_to_shell_path()
        if result.get("ok"):
            try:
                copilot_health.summary_refreshed()
            except Exception:  # noqa: BLE001 - the write, not the re-probe, is the fix
                logger.warning("PATH line written but the health re-probe failed")
        return result

    result = await run_in_threadpool(_run)
    if not result.get("ok"):
        return _error(result.get("error") or "could not update the shell profile",
                      status=409)
    return result


@router.post("/api/copilot/login")
async def api_copilot_login(body: dict | None = Body(default=None),
                            x_fused: str | None = Header(default=None)):
    """Start a browser sign-in (`copilot login`), and return the opening
    record. Guarded: spawns a process and opens a browser window.

    `{"plaintext": true}` is the person's yes to keeping the token in a plain
    file, offered only after a sign-in ended with `needs: "plaintext"`."""
    gate = _gate(x_fused, body)
    if gate is not None:
        return gate
    from fused_render import copilot_login

    try:
        plaintext = bool(isinstance(body, dict) and body.get("plaintext") is True)
        return await run_in_threadpool(copilot_login.start, plaintext)
    except copilot_login.LoginError as e:
        return _error(str(e), status=409)


@router.get("/api/copilot/login")
async def api_copilot_login_status():
    """The current sign-in record. A read — no guard, no spawn."""
    from fused_render import copilot_login

    return copilot_login.status()


@router.post("/api/copilot/login/cancel")
async def api_copilot_login_cancel(x_fused: str | None = Header(default=None)):
    """Stop a sign-in the user gave up on. Idempotent; guarded because it
    signals a process. NOT behind the D17 switch: it only signals our own
    child, and a Copilot turned off mid-sign-in must still be stoppable."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    from fused_render import copilot_login

    return await run_in_threadpool(copilot_login.cancel)
