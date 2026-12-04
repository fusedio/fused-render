"""A rough sketch of a cloned canvas for its catalog card.

The catalog card used to show one map tile per UDF — every canvas looked the
same. For a cloned canvas we know the real layout: `canvas.toml` carries each
node's x/y/width/height, the folders and the edges. This module boils that
down to a few hundred bytes the card draws as a minimap (nodes coloured by
type, folders as a soft tint, edges as faint curves).

Type is not in `canvas.toml`; it comes from the node's own file in the clone:
`<name>.py` is a UDF, `<name>.md` a note, `<name>.html` an app, and a
`<name>.json` widget is classified by its top-level `"type"`.

Folder children store x/y RELATIVE to their folder (`type = "udf-folder"`,
members in `childUdfOrder`), so the folder's origin is added here. Hidden
nodes are skipped, edges whose ends are not drawn nodes are dropped, and
duplicate edges are merged (clones carry both).

Results are memoised per clone on (canvas.toml mtime, directory mtime): the
listing is polled, and re-reading every widget file on each poll is waste.
"""
from __future__ import annotations

import os
import re
import threading
import tomllib

# One letter per drawn kind; the card owns the colours.
#   u UDF · m map · c chart · i input · w other visual (app, media, widget)
#   n note (the card leaves notes out unless the canvas has nothing else)
_MAP = {"fused-map", "map", "map-h3", "map-bounds"}
_CHART = {
    "bar-chart", "line-chart", "donut-chart", "scatter-chart", "sql-chart",
    "big-number", "sql-table", "widget-builder",
}
_INPUT = {"dropdown", "slider", "input", "form", "button", "sql-dropdown", "text"}

# A sketch is a thumbnail, not a copy: past this many nodes the extra ones
# are sub-pixel anyway, and the listing payload stays small.
MAX_NODES = 400
MAX_EDGES = 800

# The widget's own type is the first key of its JSON file; reading the head is
# enough and keeps a large widget (inline data) from being parsed in full.
_TYPE_HEAD_BYTES = 2048
_TYPE_RE = re.compile(r'"type"\s*:\s*"([^"]+)"')

_cache: dict[str, tuple[tuple[float, float], dict | None]] = {}
_lock = threading.Lock()


def _num(v, default: float = 0.0) -> float:
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else default


def _widget_kind(path: str) -> str:
    try:
        with open(path, "rb") as f:
            head = f.read(_TYPE_HEAD_BYTES).decode("utf-8", "replace")
    except OSError:
        return "w"
    m = _TYPE_RE.search(head)
    t = m.group(1) if m else ""
    if t in _MAP:
        return "m"
    if t in _CHART:
        return "c"
    if t in _INPUT:
        return "i"
    return "w"


def _kind(folder: str, files: set[str], name: str, node: dict) -> str:
    # The canvas reader's rule (templates/canvas/reader.py `kind_of`): the
    # node's own file decides, in .py, .json, .html, .md order; a node with no
    # file is a note when it carries note styling, else a UDF. Never the name:
    # `note_taker` can be a UDF.
    if f"{name}.py" in files:
        return "u"
    if f"{name}.json" in files:
        return _widget_kind(os.path.join(folder, f"{name}.json"))
    if f"{name}.html" in files:
        return "w"
    if f"{name}.md" in files or isinstance(node.get("textBoxColor"), str):
        return "n"
    return "u"


def _color(v) -> str:
    """The folder's own colour as #rrggbb (the toml stores #rrggbbaa)."""
    if isinstance(v, str) and re.fullmatch(r"#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?", v):
        return v[:7].lower()
    return "#9ca3af"


def _build(folder: str) -> dict | None:
    try:
        with open(os.path.join(folder, "canvas.toml"), "rb") as f:
            doc = tomllib.load(f)
    except (OSError, tomllib.TOMLDecodeError):
        return None
    canvas = doc.get("canvas")
    if not isinstance(canvas, dict):
        return None
    raw = [n for n in canvas.get("nodes") or [] if isinstance(n, dict) and isinstance(n.get("udfName"), str)]
    try:
        files = set(os.listdir(folder))
    except OSError:
        files = set()

    folder_nodes = [n for n in raw if n.get("type") == "udf-folder"]
    hidden_folders = {n["udfName"] for n in folder_nodes if n.get("visible") is False}
    shown_folders = [n for n in folder_nodes if n.get("visible") is not False]
    folders = [
        [
            round(_num(n.get("x"))), round(_num(n.get("y"))),
            round(_num(n.get("width"), 400)), round(_num(n.get("height"), 300)),
            _color(n.get("folderColor")),
        ]
        for n in shown_folders
    ]
    folder_idx = {n["udfName"]: i for i, n in enumerate(shown_folders)}
    parent: dict[str, str] = {}
    for n in folder_nodes:
        for child in n.get("childUdfOrder") or []:
            if isinstance(child, str):
                parent[child] = n["udfName"]

    nodes: list[list] = []
    index: dict[str, int] = {}
    for n in raw:
        if n.get("type") == "udf-folder" or n.get("visible") is False:
            continue
        name = n["udfName"]
        p = parent.get(name)
        if p in hidden_folders:
            continue
        fi = folder_idx.get(p, -1) if p is not None else -1
        ox, oy = (folders[fi][0], folders[fi][1]) if fi >= 0 else (0, 0)
        index[name] = len(nodes)
        nodes.append([
            ox + round(_num(n.get("x"))), oy + round(_num(n.get("y"))),
            round(_num(n.get("width"), 400)), round(_num(n.get("height"), 300)),
            _kind(folder, files, name, n), fi,
        ])
        if len(nodes) >= MAX_NODES:
            break
    if not nodes:
        return None

    edges: set[tuple[int, int]] = set()
    for e in canvas.get("edges") or []:
        if not isinstance(e, (list, tuple)) or len(e) < 2:
            continue
        a, b = index.get(e[0]), index.get(e[1])
        if a is None or b is None or a == b:
            continue
        edges.add((a, b))
        if len(edges) >= MAX_EDGES:
            break
    return {"nodes": nodes, "edges": [list(e) for e in sorted(edges)], "folders": folders}


def sketch(folder: str) -> dict | None:
    """The clone's sketch, or None when it has no readable canvas.toml or no
    visible node. Memoised on the toml's and the folder's mtimes (a new or
    removed widget file changes the folder's)."""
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
        # A canvas.toml this does not expect (a NaN or inf coordinate, an
        # edge that is not a pair of names, ...) costs that card its minimap,
        # never the whole catalog listing.
        result = None
    with _lock:
        _cache[folder] = (key, result)
    return result
