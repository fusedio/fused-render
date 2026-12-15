"""Core (built-in) templates staged under ~/.fused-render/.core-templates.

The templates ship *inside* the package (fused_render/templates/), but the
server no longer reads them from there. On startup we copy the packaged set
into ~/.fused-render/.core-templates/ and the server + executor read every
built-in template, registry, and helper from that copy instead of from the
read-only app bundle.

Reset-on-release: the copy is content-gated. A `.version` marker records
`<app version> <sha256 of the packaged tree>`; when it doesn't match the freshly
computed value (a fresh install, an upgrade, or an edited packaged template) the
templates are re-copied, so every release ships pristine core
templates. The digest — not the version alone — is what makes the gate honest:
version-only gating meant an edit to a packaged template inside one release was
simply never served, which is exactly how twelve retheme'd templates shipped
invisible. A marker holding a bare version string is a pre-digest install and
counts as a mismatch, so those installs heal on the next start. The copy is built in a sibling
`.staging.<pid>` dir (marker included) and swapped in with os.replace, so on
that path a request handler reading the live dir never sees a half-written
tree, and an interrupted copy leaves the old dir intact + an orphan staging dir
(never a partial live dir). Instances starting together take a cross-process lock, so
one stages and the rest find the marker matching. Where Windows will not let
the directory move (a virus scanner holding the fresh files, a running worker
holding the old tree), the staged tree is copied over the live dir instead, entries the staged tree
lacks are pruned, and the marker is written last. That path writes into the
live dir, so a reader can briefly see a mix of old and new files.

This is the core-template channel; it is distinct from the *user* override
channel at ~/.fused-render/templates/ (server.USER_TEMPLATES_DIR), which is
never touched here and always shadows a core template of the same name.
"""
import contextlib
import glob
import hashlib
import os
import shutil
import time

from fused_render import _platform
from fused_render import __version__, tasks_store
from fused_render.shell.storage import home_dir

# Source of truth: the templates shipped inside the package (app bundle).
PACKAGE_TEMPLATES_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "templates")


# Dev bypass: point this at a templates dir to read from directly, skipping the
# stage-into-home copy entirely (set it to the in-repo fused_render/templates so
# edits show up live without a version bump or a manual .core-templates wipe).
_OVERRIDE_ENV = "FUSED_RENDER_CORE_TEMPLATES"


def core_templates_dir() -> str:
    """Dest the server reads core templates from: ~/.fused-render/.core-templates.
    Resolved against home_dir() each call so FUSED_RENDER_HOME overrides work."""
    return os.path.join(home_dir(), ".core-templates")


def _marker_path(core_dir: str) -> str:
    return os.path.join(core_dir, ".version")


# __pycache__: template .py helpers are executed, so the repo/app tree can
# pick up byte-caches that differ between interpreters and runs while the
# served bytes are identical. Nothing under it is ever served — the executor
# imports the .py sources, not the caches.
#
# .venv: `copytree`'s own `ignore=shutil.ignore_patterns(".venv")` (below)
# already keeps a dev checkout's hand-built `fused_render/templates/<name>/
# .venv` out of the staged copy, but the digest is a SEPARATE walk over the
# same packaged tree — without this it still descends into and sha256's every
# file under that venv on every server start (a full multi-GB content hash for
# a directory that is never even staged), and any change inside it (a `uv
# add`, a rebuild) flips the one marker the whole packaged tree shares and
# forces a full wipe + re-stage of every OTHER template too.
#
# Everything else in the tree is in scope, including registry.json, icon.svg
# and template helpers.
_DIGEST_SKIP_DIRS = {"__pycache__", ".venv"}


def _file_digest(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 18), b""):
            h.update(chunk)
    return h.hexdigest()


def _tree_digest(root: str) -> str:
    """sha256 over the (relative path, content) pairs of every file under `root`.

    Deterministic: dirs and files are walked in sorted order and separators are
    normalised, so the same bytes on disk always hash the same regardless of
    creation order, platform or readdir order. Content only — never mtimes or
    sizes, which change without the served bytes changing and (worse) stay put
    when they do. Each entry contributes `<relpath>\\0<file sha256>\\0`, so a
    rename is as visible as an edit and no two trees can splice into the same
    stream. A missing root hashes to the empty digest rather than raising: the
    caller's copytree will produce the real error.
    """
    h = hashlib.sha256()
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in _DIGEST_SKIP_DIRS)
        for name in sorted(filenames):
            full = os.path.join(dirpath, name)
            rel = os.path.relpath(full, root).replace(os.sep, "/")
            h.update(rel.encode("utf-8"))
            h.update(b"\0")
            try:
                h.update(_file_digest(full).encode("ascii"))
            except OSError:
                # Vanished/unreadable mid-walk. Fold the fact in rather than
                # raising at import; a tree we can't fully read must not hash
                # equal to one we can.
                h.update(b"<unreadable>")
            h.update(b"\0")
    return h.hexdigest()


# Process-lifetime memo of the packaged-tree digest, keyed on PACKAGE_TEMPLATES_DIR
# so it self-corrects across the suite's per-test fake trees.
_EXPECTED_MARKER_MEMO: tuple[str, str] | None = None


def _reset_expected_marker_cache() -> None:
    """Drop the digest memo (tests only)."""
    global _EXPECTED_MARKER_MEMO
    _EXPECTED_MARKER_MEMO = None


def _expected_marker() -> str:
    """The marker a correctly staged copy of the current package would hold."""
    global _EXPECTED_MARKER_MEMO
    if _EXPECTED_MARKER_MEMO is not None and _EXPECTED_MARKER_MEMO[0] == PACKAGE_TEMPLATES_DIR:
        return _EXPECTED_MARKER_MEMO[1]
    marker = f"{__version__} {_tree_digest(PACKAGE_TEMPLATES_DIR)}"
    _EXPECTED_MARKER_MEMO = (PACKAGE_TEMPLATES_DIR, marker)
    return marker


def _read_marker(marker: str):
    try:
        with open(marker, encoding="utf-8") as f:
            return f.read().strip()
    except (OSError, ValueError):
        # OSError: absent / unreadable. ValueError (⊇ UnicodeDecodeError): the
        # marker holds non-UTF-8 garbage. Either way treat it as unstaged and
        # let the mismatch re-copy — never propagate at import. A marker written
        # by a pre-digest release (a bare version, no digest) lands in the same
        # mismatch branch, which is how those installs heal.
        return None


def _declaration(folder: str) -> list:
    out = []
    for name in ("pyproject.toml", "uv.lock", "uv.toml", ".python-version"):
        try:
            with open(os.path.join(folder, name), "rb") as f:
                out.append(f.read())
        except OSError:
            out.append(None)
    return out


def _carry_venv(old: str, new: str) -> None:
    # Keep each ready template venv across a re-stage (D1606): on macOS a fresh
    # venv costs a 7-28 s first-load scan of its native libraries, so wiping it
    # was never "a cheap relink". A changed pyproject/uv.lock drops the sidecar,
    # and the next use re-syncs in place.
    from fused_render.envinstall import READY_MARKER
    from fused_render.projectenv import SIDECAR_NAME

    venv = os.path.join(old, ".venv")
    if (os.path.isfile(os.path.join(new, "pyproject.toml"))
            and os.path.isfile(os.path.join(venv, READY_MARKER))):
        _platform.rename(venv, os.path.join(new, ".venv"))
        if _declaration(old) != _declaration(new):
            os.remove(os.path.join(new, ".venv", SIDECAR_NAME))


def _stage(core_dir: str, expected: str) -> None:
    # Stage into a private sibling dir, then swap atomically. copytree never
    # targets the live dir, so on the normal path a concurrent reader / a second
    # instance can't observe a partial tree, and the marker lands only inside a
    # complete copy. The Windows copy fallback below does write into the live
    # dir, so a reader can briefly see a mix of old and new files there.
    staging = f"{core_dir}.staging.{os.getpid()}"
    for orphan in glob.glob(glob.escape(core_dir) + ".staging.*"):
        shutil.rmtree(orphan, ignore_errors=True)
    # `.venv` is excluded on principle rather than because one is ever
    # meant to be here: this predicate never puts one inside the package
    # (`projectenv._use_home_store` keys a bundled folder to the home
    # store precisely because that tree is read-only). But a developer
    # running `uv sync` by hand in `fused_render/templates/<name>/` would
    # create one, and without this it gets copied into the staging dir on
    # every release-digest change -- a multi-gigabyte tree neither this
    # process nor the release ever asked for.
    shutil.copytree(PACKAGE_TEMPLATES_DIR, staging, ignore=shutil.ignore_patterns(".venv"))
    with open(_marker_path(staging), "w", encoding="utf-8") as f:
        f.write(expected)
    for name in os.listdir(staging):
        with contextlib.suppress(OSError):
            _carry_venv(os.path.join(core_dir, name), os.path.join(staging, name))
    shutil.rmtree(core_dir, ignore_errors=True)
    if not os.path.lexists(core_dir) and _rename_dir(staging, core_dir):
        return
    # Windows would not let the tree move, or would not let the old one go
    # (a running app's worker can hold a file or its cwd inside it). Copy the
    # staged tree over whatever is left instead, then drop what the staged
    # tree does not have, the marker last, so a copy or prune cut short still
    # reads as stale and is redone on the next start. A file that cannot be
    # overwritten raises here: crash on failure, by design. Template venvs
    # were already moved into the staged tree; they are moved back, never
    # copied.
    shutil.copytree(
        staging, core_dir, symlinks=True, dirs_exist_ok=True,
        ignore=lambda d, names: [n for n in names if n == ".venv" or (d == staging and n == ".version")],
    )
    for name in os.listdir(staging):
        venv = os.path.join(staging, name, ".venv")
        target = os.path.join(core_dir, name, ".venv")
        if os.path.isdir(venv) and not os.path.lexists(target):
            with contextlib.suppress(OSError):
                _platform.rename(venv, target)
    if not _prune(core_dir, staging, root=True):
        return
    with open(_marker_path(core_dir), "w", encoding="utf-8") as f:
        f.write(expected)
    shutil.rmtree(staging, ignore_errors=True)


def _prune(live: str, fresh: str, root: bool = False) -> bool:
    """Delete every entry under `live` that `fresh` has no counterpart for, except
    the root marker and any template's `.venv`. False if one could not be removed."""
    ok = True
    for name in os.listdir(live):
        if name == ".venv" or (root and name == ".version"):
            continue
        path = os.path.join(live, name)
        twin = os.path.join(fresh, name)
        try:
            if os.path.lexists(twin):
                if os.path.isdir(path) and not os.path.islink(path) and os.path.isdir(twin):
                    ok = _prune(path, twin) and ok
            elif os.path.isdir(path) and not os.path.islink(path):
                shutil.rmtree(path)
            else:
                os.remove(path)
        except OSError:
            ok = False
    return ok


# Windows refuses to rename a directory while any file under it is open, and
# a virus scanner opens every file copytree has just written, so the rename
# right after staging fails with "Access is denied" until the scan is done.
_RENAME_BACKOFF = (0.05, 0.1, 0.2, 0.4, 0.8, 1.6)


def _rename_dir(src: str, dst: str) -> bool:
    for delay in (*_RENAME_BACKOFF, None):
        try:
            # timeout=0: the backoff above does the waiting (the seam still
            # retries once on Windows, after 5 ms, before raising).
            _platform.replace(src, dst, timeout=0)
            return True
        except PermissionError:
            if delay is None or os.path.lexists(dst):
                return False
            time.sleep(delay)
        except OSError:
            return False
    return False


def ensure_core_templates() -> str:
    """Stage the packaged templates into the core dir if the staged copy doesn't
    match the packaged one, and return the core dir. Idempotent and cheap on the
    common path (hash the packaged tree, read the marker, compare); does the full
    wipe+copy only when they differ.

    FUSED_RENDER_CORE_TEMPLATES short-circuits everything: the named dir is used
    verbatim with no staging, so a dev can read the in-repo templates live. It is
    abspath'd (a relative value would otherwise resolve against the process CWD,
    which changes under the app) and stripped so a whitespace-only value is
    treated as unset."""
    override = (os.environ.get(_OVERRIDE_ENV) or "").strip()
    if override:
        return os.path.abspath(override)

    core_dir = core_templates_dir()
    marker = _marker_path(core_dir)

    expected = _expected_marker()

    if _read_marker(marker) != expected:
        # Several processes starting at once (many `fused-render open` apps on a
        # fresh home or after an upgrade) all see a mismatch. Without a lock
        # each wiped the live `core_dir` before swapping its own copy in — so a
        # process that had already finished staging lost `vendor/` under a
        # running app. Serialise the stage+swap and re-check inside: the first
        # process stages, every other one finds the marker matching and leaves
        # the tree alone.
        with tasks_store.locked_path(core_dir + ".lock"):
            if _read_marker(marker) == expected:
                return core_dir
            _stage(core_dir, expected)

    return core_dir
