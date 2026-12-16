"""The Omarchy theme: GET /api/omarchy/theme.

Always `{available: true, live, name, generation, watch_path, mode, colors}`.
`live: true` is the desktop's current theme, read from disk, with `watch_path`
the file that changes on every theme switch. `live: false` is Omarchy's default
theme, Tokyo Night, answered whenever there is no readable live theme (every
other OS, a Linux desktop that is not Omarchy, an unreadable palette); it never
changes and has no `watch_path`. Always a 200: the frontend asks on every load.
The reading lives in `fused_render.omarchy_theme`.
"""
from fastapi import APIRouter
from fastapi.responses import JSONResponse

from fused_render import omarchy_theme

router = APIRouter()


@router.get("/api/omarchy/theme")
def omarchy_theme_read():
    theme = omarchy_theme.read_theme()
    live = theme is not None
    return JSONResponse({"available": True, "live": live, **(theme or omarchy_theme.fallback_theme())})
