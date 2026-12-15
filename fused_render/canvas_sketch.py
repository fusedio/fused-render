"""A compact copy of a cloned canvas's layout for its catalog card.

The card draws the canvas the way the canvas page (templates/canvas) draws
it — same colours, shapes and zoom-led sizes — so its layout must be the
page's own: this module runs the page's reader (`templates/canvas/reader.py`
`main`) over the clone's `canvas.toml` and packs what the card draws into a
few hundred bytes. Kinds, default sizes, absolute positions of folder
children, the stacking level `z` and the edge lookup are therefore the
page's, never a second reading of the toml.

Only `main` is taken from the reader file (parsed out with `ast`): the
module's tail registers it with the `fused` package, which the server process
must not import just to list canvases.

Shape (`v` = 2):

  nodes   [ax, ay, w, h, kind, z, color, flags, title, udfName]
          kind: u UDF · w widget · h html app · n note
          color: a note's `textBoxColor`, else a widget's
          `widgetBackgroundColor` ("" = the page's default)
          flags: 1 hidden (`visible = false`) · 2 note gradient off
          udfName: the node's name (the card's hover tip)
  folders [ax, ay, w, h, folderColor, z, folderName]
  edges   [src, dst]: a node index, or -(folder index + 1)

Results are memoised per clone on (canvas.toml mtime, directory mtime): the
listing is polled, and re-reading every note file on each poll is waste.
"""
from __future__ import annotations

import ast
import os
import threading
from pathlib import Path

VERSION = 2

# A sketch is a thumbnail, not a copy: past this many nodes the extra ones
# are sub-pixel anyway, and the listing payload stays small.
MAX_NODES = 400
MAX_EDGES = 800
MAX_TITLE = 60

_KIND = {"udf": "u", "widget": "w", "html": "h", "note": "n"}
_READER = Path(__file__).parent / "templates" / "canvas" / "reader.py"

_cache: dict[str, tuple[tuple[float, float], dict | None]] = {}
_lock = threading.Lock()
_reader_main = None


def _reader():
    global _reader_main
    if _reader_main is None:
        tree = ast.parse(_READER.read_text(encoding="utf-8"), str(_READER))
        fn = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "main")
        ns: dict = {}
        exec(compile(ast.Module(body=[fn], type_ignores=[]), str(_READER), "exec"), ns)
        _reader_main = ns["main"]
    return _reader_main


def _r(v) -> int:
    return round(v)


def _build(folder: str) -> dict | None:
    data = _reader()(file=os.path.join(folder, "canvas.toml"))
    raw_nodes = data["nodes"][:MAX_NODES]
    if not raw_nodes:
        return None
    folders = [
        [_r(f["ax"]), _r(f["ay"]), _r(f["width"]), _r(f["height"]),
         f["folderColor"], f["z"], f["folderName"][:MAX_TITLE]]
        for f in data["folders"]
    ]
    nodes = []
    for n in raw_nodes:
        note = n["kind"] == "note"
        flags = (1 if n["visible"] is False else 0) | (2 if note and n["textBoxGradient"] is False else 0)
        nodes.append([
            _r(n["ax"]), _r(n["ay"]), _r(n["width"]), _r(n["height"]),
            _KIND[n["kind"]], n["z"],
            n["textBoxColor"] if note else ("" if n["kind"] == "udf" else n["widgetBackgroundColor"]),
            flags, n["title"][:MAX_TITLE], n["udfName"][:MAX_TITLE],
        ])
    # The page's lookup: by udfName, folders first, a later row winning.
    by_name: dict[str, int] = {}
    for i, f in enumerate(data["folders"]):
        if f["udfName"]:
            by_name[f["udfName"]] = -(i + 1)
    for i, n in enumerate(raw_nodes):
        if n["udfName"]:
            by_name[n["udfName"]] = i
    edges: list[list[int]] = []
    seen: set[tuple[int, int]] = set()
    for a_name, b_name in data["edges"]:
        a, b = by_name.get(a_name), by_name.get(b_name)
        if a is None or b is None or a == b or (a, b) in seen:
            continue
        seen.add((a, b))
        edges.append([a, b])
        if len(edges) >= MAX_EDGES:
            break
    return {"v": VERSION, "nodes": nodes, "folders": folders, "edges": edges}


def sketch(folder: str) -> dict | None:
    """The clone's sketch, or None when it has no readable canvas.toml or no
    node. Memoised on the toml's and the folder's mtimes (a new or removed
    node file changes the folder's)."""
    try:
        key = (os.stat(os.path.join(folder, "canvas.toml")).st_mtime, os.stat(folder).st_mtime)
    except OSError:
        return None
    with _lock:
        hit = _cache.get(folder)
    if hit is not None and hit[0] == key:
        return hit[1]
    try:
        result = _build(folder)
    except Exception:
        # A canvas.toml the reader refuses (a parse error, a top level that
        # is not a table, ...) costs that card its sketch, never the whole
        # catalog listing.
        result = None
    with _lock:
        _cache[folder] = (key, result)
    return result
