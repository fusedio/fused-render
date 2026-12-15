"""One-shot migration of the Fused workspace out of the iCloud-synced
``~/Documents`` tree: ``~/Documents/Fused`` -> ``~/Fused`` (D337).

Runs at the real process entry points (``cli._run_serve``,
``app._start_server_thread``) immediately BEFORE ``seed.ensure_fused_dir`` —
never from ``create_app``, so importing the server in a test cannot touch a
user's real directories (the same property ``meta_migration`` has). Order
matters: ``ensure_fused_dir`` creates the destination, and a destination that
exists is exactly what this refuses to migrate into.

Safety, all non-negotiable:

* **Move only into empty space.** The legacy dir must exist AND ``~/Fused``
  must not. Anything else logs and does nothing — never a merge, never a
  clobber.
* **Nothing is ever deleted.** The workspace is *renamed* (it holds git working
  trees; a copy-and-delete would churn every object and risk a partial tree).
* **``FUSED_RENDER_DIR`` wins, untouched.** A user who chose their own location
  is left alone entirely — migrating out from under them would be wrong, and
  the override keeps resolving exactly as it did.
* **Best-effort.** Any failure is logged and swallowed: the app starts.

Two things move, because the workspace's absolute path is written down in two
places:

a) the folder itself;
b) **absolute paths written into the app's own state** — bookmark and
   recents view urls, scheduled-message targets (a stale one fails a 400 on
   an unattended run), and the menu-bar pin (the one of these that lives
   under Application Support, not ``home_dir()``).

Re-entrant: (b) is attempted on every startup until a marker
(``home_dir()/workspace_migrated.json``) says the question is settled, gated on
its own "old shape present, new shape absent" check, so a process that died
between the folder move and the bookkeeping heals on the next start instead of
leaving orphaned state behind forever.

Never on a fresh install: when ``~/.fused-render`` does not exist there is no
pre-D337 user here, and the check writes the marker and returns before touching
``~/Documents`` at all -- the marker matters, because the first session creates
that dir and a second launch would otherwise stat ``~/Documents`` after all. That stat is a macOS TCC folder access, and at this point in boot the app
is not frontmost, so the prompt would be suppressed and a DENY cached
(``shell/fda.py``) before the onboarding wizard ever reached its FDA step.
"""
import logging
import os
import time
from urllib.parse import quote, unquote, urlsplit, urlunsplit

from fused_render import _flavor
from fused_render._branch import branch_dir
from fused_render._view_url_codec import _is_drive_path, canonical_fs_path, rooted_fs_path
from fused_render.shell import storage
from fused_render.shell.seed import fused_dir

logger = logging.getLogger(__name__)

# The pre-D337 default. A literal, not a call to anything: this is history, and
# it must keep naming the old location even as the default moves again.
LEGACY_FUSED_DIR = "~/Documents/Fused"

# Written under home_dir() once the migration question is settled, so no later
# start stats inside ~/Documents again.
_MARKER_NAME = "workspace_migrated.json"

# Shell url prefixes whose remainder is the target's absolute path, mirroring
# bookmarks._VIEW_PREFIXES / recents._VIEW_PREFIXES.
_VIEW_PREFIXES = ("/explorer/view/", "/explorer/embed/", "/view/", "/embed/")

# A bookmark may also name an app by its app page, `/apps/<folder>` (the /apps
# gallery saves one for a block-listed copy, D1700) — the same segments, so it
# follows a move the same way.
_BOOKMARK_PREFIXES = _VIEW_PREFIXES + ("/apps/",)


def legacy_dir() -> str:
    """Absolute ``~/Documents/Fused``. Path only — no I/O."""
    return os.path.abspath(os.path.expanduser(LEGACY_FUSED_DIR))


def run() -> None:
    """Migrate if and only if it is unambiguously safe to. Never raises."""
    try:
        _run()
    except Exception:  # pragma: no cover - defensive; startup must continue
        logger.exception("workspace migration failed; leaving everything as it was")


def _run() -> None:
    if os.environ.get("FUSED_RENDER_DIR"):
        # The user picked their own workspace. Nothing here applies to them.
        return
    if not os.path.isdir(storage.base_home_dir()):
        # A fresh install. Every pre-D337 user has shell state under
        # ~/.fused-render (bookmarks/prefs/templates, D75/D76), and nothing on
        # the boot path creates the dir before this runs (logs go to temp, the
        # pidfile and token to Application Support, ensure_fused_dir is after).
        # The UNNESTED base, not home_dir(): a branch install's nested dir may
        # not exist yet on a machine that has plainly run the app before.
        # No shell state means there is no legacy workspace to move, and the
        # `isdir(src)` below is a stat INSIDE ~/Documents: on macOS that fires
        # the TCC folder prompt at launch, before the wizard's FDA step, while
        # the app is not yet frontmost, which is exactly the suppressed-prompt
        # cached-DENY failure shell/fda.py documents. So we never look.
        #
        # Settled right here, not left for next time: the first session
        # creates ~/.fused-render (server.json, prefs), so a second launch
        # would pass this gate and stat ~/Documents anyway, still before FDA
        # was ever granted. Writing the marker creates the home dir, which
        # is fine now that the gate has been read.
        _write_marker(os.path.join(storage.home_dir(), _MARKER_NAME),
                      legacy_dir(), fused_dir(), "fresh-install")
        return
    marker = os.path.join(storage.home_dir(), _MARKER_NAME)
    if os.path.exists(marker):
        # Settled on an earlier start. Without this, every launch paid a stat
        # inside ~/Documents forever.
        return
    src, dst = legacy_dir(), fused_dir()
    if src == dst:
        _write_marker(marker, src, dst, "same-path")
        return
    if os.path.isdir(src):
        if os.path.exists(dst):
            logger.warning(
                "not migrating %s -> %s: the destination already exists. Both are "
                "left exactly as they are; move the contents by hand if you want "
                "them merged.", src, dst)
            _write_marker(marker, src, dst, "destination-exists")
            return
        try:
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            os.rename(src, dst)
        except OSError as exc:
            logger.warning("could not move %s to %s (%s); nothing was changed",
                           src, dst, exc)
            return
        logger.info("moved the Fused workspace %s -> %s (D337)", src, dst)
    if os.path.exists(src):
        # Still there, and not a directory we could move (a stray FILE at the
        # legacy path). Rewriting state to point at a destination nothing was
        # moved into would be worse than leaving it.
        return
    # Bookkeeping runs even when the folder move was a no-op: it is how a run
    # interrupted between the two steps heals. The marker is written only
    # AFTER it, and only when every store rewrote cleanly, so a process that
    # dies between the rename and the rewrite -- or a store that failed to
    # rewrite -- still re-enters on the next start instead of being recorded
    # as settled with stale absolute paths left in place.
    if _rewrite_state(src, dst):
        _write_marker(marker, src, dst, "done")
    else:
        logger.warning("workspace path rewrite incomplete; will retry next start")


def _write_marker(marker: str, src: str, dst: str, outcome: str) -> None:
    """Record that the migration question is settled for this home."""
    try:
        storage.write_json(marker, {"from": src, "to": dst, "outcome": outcome,
                                    "at": time.time()})
    except OSError:
        logger.warning("could not write %s; the check will run again next start",
                       marker, exc_info=True)


# --------------------------------------------------------------- path remapping

def _remap(path: object, src: str, dst: str) -> str | None:
    """`path` re-rooted from `src` to `dst`, or None when it is not under
    `src`.

    `path` is typed `object`, not `str`, because that is what the callers
    actually have: every value here comes straight out of a user's JSON
    (`rec["path"]`, `entry["target"]`) and may be anything at all. The
    isinstance guard below is the load-bearing part — `run()` swallows
    exceptions, so a raise on one corrupt value would silently abandon the
    migration part-way and leave the state half-rewritten. Annotating `str`
    made a type checker call that guard unreachable, which is an invitation to
    delete it.

    The two sides arrive in different shapes and are compared in
    ``_view_url_codec.canonical_fs_path`` form so they can meet: `src`/`dst`
    come from ``os.path.abspath`` and are backslashed on Windows, while a path
    that came back out of a view url is forward-slashed on every platform.
    Comparing the raw strings matched nothing at all on Windows.

    The result takes its separator style from `path`, so a url value goes back
    canonical and an OS-native record keeps ``os.sep``. Canonicalization is a
    1:1 character substitution, which is what lets the tail be spliced by
    offset off the original string.
    """
    if not isinstance(path, str) or not path:
        return None
    csrc, cpath = canonical_fs_path(src), canonical_fs_path(path)
    # A drive path is compared case-insensitively (the volume is); the suffix
    # below is spliced from the ORIGINAL string, so it keeps its spelling.
    ksrc = csrc.lower() if _is_drive_path(csrc) else csrc
    kpath = cpath.lower() if _is_drive_path(cpath) else cpath
    if kpath != ksrc and not kpath.startswith(ksrc + "/"):
        return None
    return (canonical_fs_path(dst) if cpath == path else dst) + path[len(src):]


def _rooted(segments: list[str]) -> str:
    """Decoded url segments -> the absolute path they name, mirroring
    bookmarks._decode_fs_path (a Windows drive path is already absolute; a
    POSIX one needs its leading slash back)."""
    return rooted_fs_path("/".join(segments))


def _encode(path: str) -> str:
    """Absolute path -> url path segments, mirroring
    _view_url_codec.view_url_path — including its rule that ONLY a drive-letter
    path has its backslashes normalized. An unconditional replace here split a
    legal POSIX filename ("weird\\name.html") into two segments and wrote a
    bookmark for a path that does not exist."""
    return "/".join(quote(seg, safe="!*'()")
                    for seg in canonical_fs_path(path).lstrip("/").split("/") if seg)


def _remap_url(url: object, src: str, dst: str,
               prefixes: tuple[str, ...] = _VIEW_PREFIXES) -> str | None:
    """A shell view url re-rooted from `src` to `dst`, or None when it does not
    point into `src`. The query string is carried through untouched — it holds
    the page's params, and re-encoding it would rewrite bytes we do not own.

    `url` is `object` for the same reason `_remap`'s `path` is: it arrives
    from bookmarks.json / recents.json and is only a string if the file says
    so."""
    if not isinstance(url, str):
        return None
    try:
        parts = urlsplit(url)
    except ValueError:
        return None
    for prefix in prefixes:
        if parts.path.startswith(prefix):
            rest = parts.path[len(prefix):]
            break
    else:
        return None
    segments = [unquote(s) for s in rest.split("/") if s]
    if not segments:
        return None
    if len(segments) == 1 and segments[0].startswith("_"):
        # A shell sentinel (`_prefs`, `_panel`, ...) names no path of its own.
        return None
    remapped = _remap(_rooted(segments), src, dst)
    if remapped is None:
        return None
    return urlunsplit(("", "", prefix + _encode(remapped), parts.query, parts.fragment))


# ---------------------------------------------------------------- state files

def rewrite_absolute_paths(src: str, dst: str) -> None:
    """Re-root every store here that writes absolute paths, `src` -> `dst`.

    Public because the same four stores go stale when ONE APP FOLDER moves,
    not just when the whole workspace does — `app_state_move.rewrite_stores`
    (D548) hands this an app's old and new roots. All the rewriters are plain
    prefix remaps, so the radius of the move never mattered to them."""
    _rewrite_state(src, dst)


def _rewrite_state(src: str, dst: str) -> bool:
    """True when every store rewrote (or had nothing to do); False when any
    raised. A failure is logged and the others still run."""
    # community installs.json is deliberately absent here: the community
    # marketplace no longer produces installed copies (fused_render/
    # community.py), and installs.json from before that change is left on
    # disk untouched — nothing reads or writes it any more, so there is
    # nothing here for a workspace move to keep in step.
    ok = True
    for label, fn in (("bookmarks", _rewrite_bookmarks),
                      ("recents", _rewrite_recents),
                      ("scheduled messages", _rewrite_schedule),
                      ("the menu-bar pin", _rewrite_pin)):
        try:
            fn(src, dst)
        except Exception:
            ok = False
            logger.exception("could not rewrite workspace paths in %s", label)
    return ok


def _rewrite_bookmarks(src: str, dst: str) -> None:
    rewrite_bookmarks(src, dst)


def rewrite_bookmarks(src: str, dst: str) -> bool:
    """The bookmark tree stores view urls; folders nest to any depth (D121).
    Re-root every one naming `src` or anything under it at `dst`; True when
    something changed.

    Public because a star follows its file (D1700): the explorer's rename and
    move (`fs_mutate._fs_rename`) call this for a FILE as well, which no app
    or workspace move ever covered — renaming a starred file used to drop its
    star silently."""
    path = os.path.join(storage.home_dir(), "bookmarks.json")
    items = storage.read_json(path)
    if not isinstance(items, list):
        return False
    changed = False

    def walk(entries: list) -> None:
        nonlocal changed
        for item in entries:
            if not isinstance(item, dict):
                continue
            children = item.get("children")
            if isinstance(children, list):
                walk(children)
            remapped = _remap_url(item.get("url"), src, dst, _BOOKMARK_PREFIXES)
            if remapped is not None and remapped != item.get("url"):
                # A favourite of the moved item ITSELF that still wears its
                # default name (the old basename, or that made unique:
                # "notes.txt-2") takes the new one: a star left reading
                # "notes.txt" after the rename reads as a star that did not
                # follow. A name the user gave it stays.
                if _url_names_exactly(item.get("url"), src) and \
                        _is_default_name(item.get("name"), src):
                    new_name = os.path.basename(dst.rstrip("/\\"))
                    if new_name:
                        item["name"] = new_name
                item["url"] = remapped
                changed = True

    walk(items)
    if changed:
        storage.write_json(path, items)
        logger.info("rewrote workspace paths in %s", path)
    return changed


def _url_names_exactly(url: object, src: str) -> bool:
    """`url` names `src` itself (not something under it)."""
    if not isinstance(url, str):
        return False
    try:
        path = urlsplit(url).path
    except ValueError:
        return False
    for prefix in _BOOKMARK_PREFIXES:
        if path.startswith(prefix):
            segments = [unquote(s) for s in path[len(prefix):].split("/") if s]
            # `_remap` onto an empty root leaves only what lies below `src`.
            return bool(segments) and _remap(_rooted(segments), src, "") == ""
    return False


def _is_default_name(name: object, src: str) -> bool:
    """The name a ★ gives a favourite of `src` by default: its basename, or
    that made unique (`-1`, `-2`, D97) — the frontend's
    `isDefaultFavouriteName` (shell/workspace/newtab-lib.ts)."""
    base = os.path.basename(src.rstrip("/\\"))
    if not isinstance(name, str) or not base:
        return False
    if name == base:
        return True
    tail = name[len(base) + 1:] if name.startswith(base + "-") else ""
    return tail.isdigit()


def _rewrite_recents(src: str, dst: str) -> None:
    path = os.path.join(storage.home_dir(), "recents.json")
    data = storage.read_json(path)
    entries = data.get("entries") if isinstance(data, dict) else None
    if not isinstance(entries, list):
        return
    changed = False
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        remapped = _remap_url(entry.get("url"), src, dst)
        if remapped is not None:
            entry["url"] = remapped
            changed = True
    if changed:
        storage.write_json(path, data)
        logger.info("rewrote workspace paths in %s", path)


def _rewrite_schedule(src: str, dst: str) -> None:
    """Scheduled entries carry an absolute `target`; a stale one fails a 400 on
    an unattended run."""
    from fused_render import schedule

    path = schedule.store_path()
    data = storage.read_json(path)
    entries = data.get("entries") if isinstance(data, dict) else None
    if not isinstance(entries, list):
        return
    changed = False
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        remapped = _remap(entry.get("target"), src, dst)
        if remapped is not None:
            entry["target"] = remapped
            changed = True
    if changed:
        storage.write_json(path, data)
        logger.info("rewrote workspace paths in %s", path)


def _app_support_dir() -> str:
    """``~/Library/Application Support/fused-render``, branch-nested.

    A deliberate duplicate of ``app.APP_SUPPORT_DIR`` rather than an import:
    ``app`` is the desktop menu-bar entry point (heavy, AppKit-adjacent startup
    state) and it already imports and calls this module, so importing back
    would be a cycle. Built through the same ``branch_dir`` on the same base so
    a ``FUSED_RENDER_BRANCH`` install operates on its OWN nested path, exactly
    as ``storage.home_dir()`` does. Expanded per call, not at import, so it
    follows HOME the way every other path here does.
    """
    return branch_dir(_flavor.app_support_base())


def _rewrite_pin(src: str, dst: str) -> None:
    """pin.json holds the menu-bar pin's one absolute path (D97, SPEC §25
    PV-7) — a stale one leaves the pinned view unopenable until the user
    re-pins. It is the only state file here that lives under Application
    Support instead of ``home_dir()``, which is how it was missed.

    Merged, never clobbered, for the same reason ``pin_store.save_pin``
    merges: ``size`` is a window preference, not a property of the pinned
    file. A missing, corrupt or wrong-shaped file is "nothing to do", matching
    ``pin_store``'s own "no pin, never raise".
    """
    from fused_render import pin_store

    path = os.path.join(_app_support_dir(), pin_store.PIN_FILENAME)
    data = storage.read_json(path)
    if not isinstance(data, dict):
        return
    remapped = _remap(data.get("path"), src, dst)
    if remapped is None:
        return
    data["path"] = remapped
    storage.write_json(path, data)
    logger.info("rewrote the workspace path in %s", path)
