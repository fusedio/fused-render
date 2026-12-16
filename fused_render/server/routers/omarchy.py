"""The current Omarchy desktop theme: GET /api/omarchy/theme.

`{available: false}` on any machine without an Omarchy theme (every other OS,
or a Linux desktop that is not Omarchy) — a 200, because the frontend asks on
every load and "not Omarchy" is the normal answer. Otherwise
`{available, name, generation, watch_path, mode, colors}`; the reading lives in
`fused_render.omarchy_theme`.
"""
from fastapi import APIRouter
from fastapi.responses import JSONResponse

from fused_render import omarchy_theme

router = APIRouter()


@router.get("/api/omarchy/theme")
def omarchy_theme_read():
    theme = omarchy_theme.read_theme()
    if theme is None:
        return JSONResponse({"available": False})
    return JSONResponse({"available": True, **theme})
