"""Image resize / JPEG conversion with Pillow, for the systems that have no
`sips` (Linux, Windows). macOS keeps `sips` (browser.py, filereader.py), so
nothing there changes; these are the same three operations.

Pillow ships with the desktop install (`[bundled]`). Every function answers
False / 0 instead of raising when it is missing or the file is not an image,
exactly as a failed `sips` does.
"""
from __future__ import annotations

import os


def width(path: str) -> int:
    """Pixel width of the image, 0 when unknown."""
    try:
        from PIL import Image
        with Image.open(path) as im:
            return int(im.size[0])
    except Exception:  # noqa: BLE001
        return 0


def _save(im, dst: str, fmt: str, **opts) -> None:
    # Written beside `dst` and renamed, so `dst == src` works and a failure leaves the original.
    tmp = f"{dst}.{os.getpid()}.imgtmp"
    try:
        im.save(tmp, fmt, **opts)
        os.replace(tmp, dst)
    finally:
        try:
            os.remove(tmp)
        except OSError:
            pass


def _read(src: str):
    """The image fully in memory with its file CLOSED (Windows will not replace a file that is open,
    and `dst` may be `src`), plus its format."""
    from PIL import Image
    with Image.open(src) as im:
        im.load()
        return im.copy(), im.format or "PNG"


def fit(src: str, dst: str, bound: int) -> bool:
    """`src` scaled down so neither side exceeds `bound` (never up), format
    kept. sips `-Z`."""
    try:
        from PIL import Image
        im, fmt = _read(src)
        if max(im.size) > bound:
            im.thumbnail((bound, bound), Image.LANCZOS)
        elif src == dst:
            return True
        _save(im, dst, fmt)
        return True
    except Exception:  # noqa: BLE001
        return False


def to_jpeg(src: str, dst: str, quality: int = 80, fit: int | None = None, max_width: int | None = None) -> bool:
    """`src` as a JPEG at `dst`. `fit` bounds the longer side (sips `-Z`);
    `max_width` bounds the width alone (sips `--resampleWidth`), aspect kept."""
    try:
        from PIL import Image
        im, _fmt = _read(src)
        if fit and max(im.size) > fit:
            im.thumbnail((int(fit), int(fit)), Image.LANCZOS)
        elif max_width and im.size[0] > int(max_width):
            w, h = im.size
            im = im.resize((int(max_width), max(1, round(h * int(max_width) / w))), Image.LANCZOS)
        if im.mode not in ("RGB", "L"):
            im = im.convert("RGB")
        _save(im, dst, "JPEG", quality=int(quality))
        return True
    except Exception:  # noqa: BLE001
        return False
