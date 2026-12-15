"""Self-update endpoints (update/mac.py, update/linux.py). Status itself rides
/api/config's `update` field so the shell's existing 5s poll carries it —
these POSTs only trigger work. Both mutate (network + an artifact written to
disk — staged beside the mac bundle and applied on quit, or an AppImage
replaced in place), so they carry the D3 X-Fused guard; they 404 when no
update manager is running (dev server or CLI)."""
from fastapi import APIRouter, Header, HTTPException
from pydantic import BaseModel

from fused_render import update
from fused_render.server.common import _require_fused

router = APIRouter()


def _manager():
    manager = update.manager()
    if manager is None:
        raise HTTPException(status_code=404, detail="self-update is not available here")
    return manager


@router.post("/api/update/check")
def api_update_check(x_fused: str | None = Header(default=None)):
    if (error := _require_fused(x_fused)) is not None:
        return error
    # Throttled (mac_update.MIN_CHECK_GAP_S): the client fires this when the
    # app comes back to the front, and a run of focus flips must not become a
    # run of CDN fetches. The auto loop's own tick passes force=True.
    manager = _manager()
    manager.check()
    # A check on return/press that finds a release starts the download too
    # when "Automatically download updates" is on, not only the 5-min tick.
    manager.maybe_auto_install()
    return manager.status()


class InstallRequest(BaseModel):
    # The `latest_version` the client's own status had on screen when the
    # button was pressed. UpdateManager.install() compares this against
    # what its pre-install recheck confirms is actually current, and defers
    # rather than installs on a mismatch — see its docstring for why a
    # server-side snapshot alone can't catch that race. Optional so an
    # older client build (with no such field) still gets the previous,
    # looser behavior instead of a hard validation error.
    expected_version: str | None = None


@router.post("/api/update/install")
def api_update_install(body: InstallRequest | None = None,
                       x_fused: str | None = Header(default=None)):
    if (error := _require_fused(x_fused)) is not None:
        return error
    return _manager().install(expected_version=body.expected_version if body else None)


# -- rollback (update/rollback.py) --------------------------------------------


@router.get("/api/update/rollback")
def api_update_rollback_options():
    """The releases the Settings "Roll back" row offers, each with the data
    changes it predates. A network read of the release index, so only when
    the row is opened."""
    return _manager().rollback_options()


class RollbackRequest(BaseModel):
    version: str


@router.post("/api/update/rollback")
def api_update_rollback(body: RollbackRequest,
                        x_fused: str | None = Header(default=None)):
    if (error := _require_fused(x_fused)) is not None:
        return error
    return _manager().start_rollback(body.version)


@router.post("/api/update/resume")
def api_update_resume(x_fused: str | None = Header(default=None)):
    """End the hold a rollback set, and check for a release."""
    if (error := _require_fused(x_fused)) is not None:
        return error
    return _manager().resume_updates()
