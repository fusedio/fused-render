"""Shell user-data dir (~/.fused-render) and atomic JSON I/O.

Shared foundation for every shell state backend: one home dir, one pair of
read/write helpers. Adding a resource = a new module that resolves a path
under home_dir() and uses read_json/write_json.

The dir also roots the user-template override channel under its templates/
subdir (server.py's USER_TEMPLATES_DIR = home_dir()/templates, D76): the home
holds bookmarks.json + templates/. server imports home_dir from here, never
the reverse (no server <-> shell import cycle).
"""
import json
import os
import tempfile


def home_dir() -> str:
    """User-data dir for shell state. FUSED_RENDER_HOME overrides the default
    ~/.fused-render — tests set it so they never touch the real home dir.

    When a branch ref is set (FUSED_RENDER_BRANCH, see fused_render._branch),
    all shell state (templates, bookmarks, prefs) nests under
    ~/.fused-render/branches/<ref>/ so parallel branches don't collide; baseline
    (no ref) is the unnested dir, byte-identical to today."""
    from fused_render._branch import branch_dir

    return branch_dir(base_home_dir())


def base_home_dir() -> str:
    """The unnested ``~/.fused-render`` (or FUSED_RENDER_HOME), whatever branch
    ref is set. Its mere existence is the "this machine has run fused-render
    before" witness ``workspace_migration`` gates on — a branch install's
    nested dir may not exist yet while the baseline's does."""
    return os.environ.get("FUSED_RENDER_HOME") or os.path.expanduser("~/.fused-render")


def read_json(path: str):
    """Parse the JSON at `path`; return None if it is absent OR corrupt. The
    None-vs-value distinction lets a caller tell 'never written' from an empty
    resource (e.g. the bookmarks `exists` flag / one-time import gate)."""
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    # NotADirectoryError: a FILE sits where a folder of the path would be
    # (`browser/CLAUDE.md/.fused/profile.json`), so nothing is there to read.
    except (FileNotFoundError, NotADirectoryError, ValueError):
        return None


def write_json(path: str, data) -> None:
    """Atomically write `data` as JSON to `path` (temp file in the same dir +
    os.replace), creating the home dir if needed. Last write wins — no locking
    (single local user, D3)."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


