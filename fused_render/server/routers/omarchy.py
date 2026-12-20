"""The Omarchy theme: GET /api/omarchy/theme.

`{available: true, name, generation, watch_path, mode, colors}` on an Omarchy
desktop: the current theme read from disk, with `watch_path` the file that
changes on every theme switch. `{available: false}` everywhere else (another
OS, a Linux desktop that is not Omarchy, an unreadable palette). Always a 200:
the frontend asks on every load. The reading lives in `fused_render.omarchy_theme`.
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
