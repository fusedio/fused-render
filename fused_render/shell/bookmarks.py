"""GET/PUT /api/bookmarks — the bookmark tree at ~/.fused-render/bookmarks.json.

Whole-file, last-write-wins: the tree is tiny (a handful of items, folders
nesting to arbitrary depth — D121, revising D44's one-level rule) so there is
no partial-update API — the shell PUTs the entire tree on each mutation.

The GET `exists` flag distinguishes an absent/corrupt file from a valid
(possibly empty) one — a user who deletes every bookmark leaves an existing
`[]` file, which still reports `exists=true`. See frontend lib/bookmarks.ts.

GET also reports `missing`: bookmark ids whose target is confirmed gone (see
the "missing-file flag" section below) — display-only, recomputed every GET,
never persisted or round-tripped through PUT.
"""
import asyncio
import os
import re
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import unquote, urlsplit

from fastapi import APIRouter, Body, Header
from fastapi.responses import JSONResponse

from fused_render._view_url_codec import canonical_fs_path, rooted_fs_path
from fused_render.shell import storage

router = APIRouter()

_VIEW_PREFIXES = ("/explorer/view/", "/explorer/embed/", "/view/", "/embed/")


def _require_fused(x_fused: str | None) -> JSONResponse | None:
    # Same D3 guard as server._require_fused (a custom header forces a CORS
    # preflight that fails cross-origin, blocking a blind foreign PUT).
    # Duplicated deliberately: shell/ must not import server (no server<->shell
    # cycle — the router is imported the other way in create_app).
    if x_fused != "1":
        return JSONResponse({"error": "missing X-Fused header"}, status_code=403)
    return None


def _path() -> str:
    return os.path.join(storage.home_dir(), "bookmarks.json")


# Bookmark name -> uniqueness stem, mirroring sanitizeBookmarkStem in the
# frontend (lib/bookmarks.ts): path separators, the colon and control chars
# become "-". The char class must stay in sync with the TS regex.
_STEM_UNSAFE = re.compile(r"[/\\:\x00-\x1f\x7f]")


def _name_key(name: str) -> str:
    """D97 uniqueness comparison key: the sanitized stem, lowercased. Keying
    on the stem (not the raw name) means two names that sanitize alike
    (`a/b` vs `a:b`) count as duplicates."""
    return _STEM_UNSAFE.sub("-", name).strip().lower()


def _dedupe_names(items: list) -> bool:
    """One-time migration (D97): make bookmark names globally unique by
    sanitized-stem key (case-insensitive), across top-level bookmarks and
    folder children (folder names are a separate namespace and are left
    alone). The oldest bookmark by created_at keeps its name; each newer
    duplicate gets the first `-1`, `-2`, ... suffix whose key collides with
    nothing already in the tree ("-" and digits survive sanitization, so
    suffixed keys stay distinct). Idempotent — returns True only when
    something was renamed. Folders nest to arbitrary depth (D121) — the walk
    recurses so a bookmark in a grandchild folder shares the same namespace."""
    bookmarks = []

    def collect(entries: list) -> None:
        for item in entries:
            if not isinstance(item, dict):
                continue
            if item.get("type") == "folder":
                children = item.get("children")
                if isinstance(children, list):
                    collect(children)
            else:
                bookmarks.append(item)

    collect(items)
    named = [b for b in bookmarks if isinstance(b.get("name"), str)]
    # Suffix candidates must dodge EVERY current name (including a pre-existing
    # literal "x-1"), not just the ones processed so far.
    taken = {_name_key(b["name"]) for b in named}
    seen = set()
    changed = False
    for b in sorted(named, key=lambda b: b.get("created_at") or 0):
        key = _name_key(b["name"])
        if key not in seen:
            seen.add(key)  # first (oldest) holder keeps the name
            continue
        n = 1
        while _name_key(f"{b['name']}-{n}") in taken:
            n += 1
        b["name"] = f"{b['name']}-{n}"
        taken.add(_name_key(b["name"]))
        changed = True
    return changed


def _sanitize_tree(items: list) -> bool:
    """Drop entries the sidebar cannot render (D121: folders nest to arbitrary
    depth, revising D44). An entry — at the top level or inside any folder's
    `children` — is kept iff it is a dict AND either a bookmark (string `url`)
    or a folder (`type == "folder"` with a list `children`, sanitized
    recursively). Anything else (urlless plain dict, folder with non-list
    children, non-dict) would render as a bookmark row and crash reading its
    missing `.url`, blanking the whole shell — the same failure at every
    level, so the top level gets the same rule rather than D44's leniency.
    Mutates in place; returns True only when something was removed (same
    write-only-on-change posture as _dedupe_names). No cycle guard: the tree
    always comes from json.load, which cannot produce reference cycles."""
    changed = False
    kept = []
    for item in items:
        if not isinstance(item, dict):
            changed = True
            continue
        if item.get("type") == "folder":
            children = item.get("children")
            if not isinstance(children, list):
                changed = True
                continue
            if _sanitize_tree(children):
                changed = True
        elif not isinstance(item.get("url"), str):
            changed = True
            continue
        kept.append(item)
    items[:] = kept
    return changed


# Home: the app's front door, `/home`, or `/` (App.tsx redirects it there) —
# the frontend's `isHomeBookmarkUrl` (lib/bookmarks.ts), which reads it as the
# workspace's `isHomeUrl` does: the path before any query or hash, compared
# whole. Must stay in sync with it.
_HOME_PATHS = ("/home", "/", "")


def _is_home_url(url: str) -> bool:
    return re.split(r"[?#]", url, maxsplit=1)[0] in _HOME_PATHS


def _retire_pins_and_home(items: list) -> bool:
    """Two rules that retire what older builds could store (owner,
    2026-12-04), applied to every tree read (GET) and written (PUT):

    - NO PINNED BOOKMARKS ("keep bookmark, remove pins"): a bookmark's
      `pinned` key is dropped and the bookmark kept where it is — pinned rows
      were the head of the top-level list, so they stay on top, as ordinary
      bookmarks, in the same order.
    - HOME CANNOT BE BOOKMARKED ("you can't bookmark home"): a bookmark whose
      url is Home (`_is_home_url`) is removed, at any folder depth; a folder
      it leaves empty stays a folder.

    Runs after _sanitize_tree (every entry is a dict, every bookmark has a
    string url). Mutates in place; returns True only when something changed,
    so GET rewrites the file once and then reads it as it is."""
    changed = False
    kept = []
    for item in items:
        if item.get("type") == "folder":
            if _retire_pins_and_home(item["children"]):
                changed = True
        else:
            if _is_home_url(item["url"]):
                changed = True
                continue
            if "pinned" in item:
                del item["pinned"]
                changed = True
        kept.append(item)
    items[:] = kept
    return changed


# ------------------------------------------------------ missing-file flag (GET)
#
# GET /api/bookmarks additionally reports which bookmarks' targets are
# confirmed gone (a "missing" id list) — display-only, computed fresh on every
# GET and never written into bookmarks.json or round-tripped through PUT (the
# whole-tree PUT contract, D75, stays exactly the tree the frontend sent).
# Existence checks fan out concurrently under one wall-clock budget and are
# bounded, mirroring recents.py's CHECK_BUDGET_S/_CHECK_POOL — the tree is "a
# handful of items" (module intro) but one could still sit on a slow
# filesystem, and this endpoint must stay bounded regardless. A check
# that outlives the budget is NOT flagged (fail open): a possibly-stale row
# beats a stalled sidebar. Unlike recents (files-only, D22), a bookmark may
# target a directory listing too, so this uses os.path.exists, not isfile.

_MISSING_CHECK_BUDGET_S = 1.5
_MISSING_CHECK_POOL = ThreadPoolExecutor(
    max_workers=16, thread_name_prefix="bookmarks-exists"
)


def _flatten_bookmarks(items: list) -> list:
    """All bookmark leaves (not folders), at every depth, in tree order — the
    set the missing-file check fans its probes over. Folders nest to arbitrary
    depth (D121); mirrors _dedupe_names' own collect() walk."""
    out = []

    def walk(entries: list) -> None:
        for item in entries:
            if not isinstance(item, dict):
                continue
            if item.get("type") == "folder":
                children = item.get("children")
                if isinstance(children, list):
                    walk(children)
            else:
                out.append(item)

    walk(items)
    return out


_APP_PAGE_PREFIX = "/apps/"


def plain_star_path(url: str) -> str | None:
    """The path a favourite stars when it stars a PLAIN item (D1700): the file
    or folder of an explorer address with no parameters, or the folder of an
    app page (`/apps/<folder>`), in canonical form without a trailing slash.
    None for a saved view (any query), a shell sentinel, a remote location or
    anything else. The frontend's twin is `plainStarPath`
    (platform/lib/app-star.ts) — the two must read a url the same way."""
    if not isinstance(url, str):
        return None
    try:
        parts = urlsplit(url)
    except ValueError:
        return None
    if parts.query or parts.fragment:
        return None
    path = parts.path
    if path.startswith(("/view/", "/embed/")):
        path = "/explorer" + path
    if path.startswith(_APP_PAGE_PREFIX):
        rest = path[len(_APP_PAGE_PREFIX):]
        segments = [unquote(s) for s in rest.split("/") if s]
        if not segments or (len(segments) == 1 and segments[0].startswith("_")):
            return None
        fs_path = rooted_fs_path("/".join(segments))
    else:
        fs_path = _decode_fs_path(path)
        if fs_path is None:
            return None
    canon = canonical_fs_path(fs_path)
    return canon.rstrip("/") if len(canon) > 1 else canon


def plain_star_paths() -> set[str]:
    """`plain_star_path` of every saved favourite, at every depth — what the
    /apps gallery's Favourites view matches an app's folder and entry page
    against, so a star saved on either (or on its app page) lists the app."""
    items = storage.read_json(_path())
    if not isinstance(items, list):
        return set()
    out = set()
    for leaf in _flatten_bookmarks(items):
        p = plain_star_path(leaf.get("url"))
        if p is not None:
            out.add(p)
    return out


def star_key(fs_path: str) -> str:
    """An app's folder or entry path in the form `plain_star_paths` holds."""
    canon = canonical_fs_path(fs_path)
    return canon.rstrip("/") if len(canon) > 1 else canon


def _bookmark_missing(url: str) -> bool:
    """Whether a bookmark's target is CONFIRMED gone: only when its url decodes
    to a real fs path (_decode_fs_path) AND a probe proves absence. A
    url naming no fs target at all (sentinel, unparseable) is never flagged —
    there's nothing to confirm missing, so it reads as present."""
    fs_path = _decode_fs_path(url)
    if fs_path is None:
        return False
    return not os.path.exists(fs_path)


async def _compute_missing(leaves: list) -> list:
    """Ids of `leaves` (from _flatten_bookmarks) whose target is confirmed
    missing, checked concurrently on a dedicated pool under one budget (see
    module note above) — mirrors recents._keep_entry's fan-out/fail-open shape.

    Walks `candidates`/`tasks` in lockstep by INDEX (mirrors recents.get_recents'
    `enumerate(tasks)` pairing), not by iterating the `done` set directly: a
    `set` of Task objects has no defined iteration order, which would make the
    returned id list nondeterministic between requests."""
    candidates = [
        b for b in leaves
        if isinstance(b.get("id"), str) and isinstance(b.get("url"), str)
    ]
    if not candidates:
        return []
    loop = asyncio.get_running_loop()

    async def check(url: str) -> bool:
        try:
            return await loop.run_in_executor(_MISSING_CHECK_POOL, _bookmark_missing, url)
        except Exception:
            return False  # unexpected error -> fail open, don't flag

    tasks = [asyncio.ensure_future(check(b["url"])) for b in candidates]
    done, pending = await asyncio.wait(tasks, timeout=_MISSING_CHECK_BUDGET_S)
    missing_ids = []
    for b, t in zip(candidates, tasks):
        # check() never raises, but stay defensive: skip on error/cancellation.
        if t in done and not t.cancelled() and t.result():
            missing_ids.append(b["id"])
    for t in pending:
        t.cancel()  # deadline hit; underlying thread finishes on its own
    return missing_ids


@router.get("/api/bookmarks")
async def get_bookmarks():
    data = storage.read_json(_path())
    # Absent or corrupt (not a list) -> report not-yet-written; a valid file
    # (even []) reports exists=true.
    if not isinstance(data, list):
        return {"exists": False, "bookmarks": [], "missing": []}
    # Order matters: sanitize before dedupe, so a dropped garbage entry never
    # claims a name that a real bookmark would then get suffixed around.
    changed = _sanitize_tree(data)
    # …and before dedupe too: a retired Home bookmark claims no name either.
    if _retire_pins_and_home(data):
        changed = True
    # Pre-D97 files may hold duplicate names; migrate once (write only when
    # something actually changed — the normal GET stays read-only).
    if _dedupe_names(data):
        changed = True
    if changed:
        storage.write_json(_path(), data)
    missing = await _compute_missing(_flatten_bookmarks(data))
    return {"exists": True, "bookmarks": data, "missing": missing}


@router.put("/api/bookmarks")
def put_bookmarks(
    bookmarks: list = Body(...), x_fused: str | None = Header(default=None)
):
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    # A write never stores a pin or a Home bookmark (_retire_pins_and_home) —
    # an older tab still running the pinned build PUTs its tree as it holds it.
    # Sanitized first, as GET does, so the retire walk reads well-formed
    # entries only.
    _sanitize_tree(bookmarks)
    _retire_pins_and_home(bookmarks)
    storage.write_json(_path(), bookmarks)
    return {"ok": True, "count": len(bookmarks)}


def _decode_fs_path(url: str) -> str | None:
    """Decode a bookmark shell url to the absolute filesystem path it targets,
    WITHOUT checking disk — used by the missing-file flag (_bookmark_missing,
    above).

    Mirrors frontend router.fsPathFromLocation: strip the /view/ or /embed/
    prefix and query, decode each path segment. Sentinel urls resolve to None
    (nothing to check)."""
    try:
        parts = urlsplit(url)
    except ValueError:
        return None
    path = parts.path
    for prefix in _VIEW_PREFIXES:
        if path.startswith(prefix):
            rest = path[len(prefix):]
            break
    else:
        return None
    segments = [unquote(s) for s in rest.split("/") if s]
    # Any `_`-prefixed top-level pathname is a shell sentinel (`_panel`, `_tab`,
    # `_prefs`, `_templates`, `_mounts`, `_account`, ...) — the whole
    # namespace is shell-owned, so reject the prefix rather than enumerating
    # names (mirrors recents._decoded_fs_path). All of these are genuinely
    # bookmarkable via StaticBreadcrumb (D125: `_account` bookmarks must keep
    # working), so treating only `_panel`/`_tab` as sentinels would decode the
    # rest to fake paths like `/_prefs` and falsely flag them missing. A real
    # file/dir named e.g. `_panel` nested DEEPER is not a sentinel (only an
    # exact single top-level segment is) and gets checked like any other path.
    if not segments or (len(segments) == 1 and segments[0].startswith("_")):
        return None
    # An `s3:` first segment is a remote location (`/explorer/view/s3:/b/k`,
    # the frontend's path-url codec), not a local path: nothing on disk to
    # probe, so it is never flagged missing.
    if segments[0] == "s3:":
        return None
    joined = "/".join(segments)
    return rooted_fs_path(joined)
