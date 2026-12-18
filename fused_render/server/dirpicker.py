"""The user's OWN "choose a folder" dialog, raised from the server process.

A template that has to write something somewhere needs a destination, and the
honest way to ask for one is the dialog the operating system already provides:
NSOpenPanel, zenity. Every alternative is worse. The app's UI runs
in the user's real default browser (`webbrowser.open`, app.py), not an app-owned
webview, so `webkitdirectory` and `showDirectoryPicker` are both dead ends —
a browser deliberately strips the absolute path, and every `/api/fs/*` endpoint
requires `os.path.isabs`. Hence this: the dialog is raised by the process that
already has filesystem authority, and the path never leaves it.

Which backend a machine gets (`_choose_backend`, a pure function so it can be
tested as one):

* **macOS, packaged app** → `appkit`. uvicorn runs on a daemon thread inside the
  same rumps/AppKit process (app.py's `_start_server_thread`), so there is a
  main thread to hop onto and `menubar_pin` can raise a real NSOpenPanel — the
  app's own dialog, with its sidebar and favourites.
* **macOS, `fused-render serve`** → `osascript`. No AppKit run loop exists, so a
  block posted with `callAfter` would never be delivered; `choose folder` in a
  child process is the established way this server already shells out to
  AppleScript.
* **Linux** → `linux` (zenity / kdialog / tkinter), but only with a display.
* **Windows** → `win32`, the shell's IFileDialog on a dedicated STA thread
  (`_win32_dirpicker.py`), when pywin32 is installed.
* **anything else, or a headless Linux** → no backend at all, which is what
  `/api/config`'s `native_dir_picker: false` tells the templates so they use the
  in-page dialog instead of waiting on a modal nobody can see.

Two invariants every backend shares, because a modal dialog is not an ordinary
subprocess:

* **a cancel is an answer.** It returns None and reads as a cancel all the way
  out to the page. Reporting it as an error makes the page pop a second,
  different chooser at someone who just said no.
* **one dialog at a time, and never forever.** A non-blocking claim refuses a
  second request rather than stacking modals, and every wait is bounded — an
  unanswered dialog must fail the request instead of pinning a threadpool
  worker for the life of the process.

  Those two pull against each other when a wait times out over a dialog that is
  STILL UP, which the in-process backend cannot take down. Freeing the claim
  there stacks a second modal on the first; keeping it forever wedges the picker.
  So the claim is handed to the dialog itself and clears when the dialog really
  ends — see the one-dialog claim section below, and `DialogAbandoned`.
"""
import functools
import os
import shutil
import subprocess
import sys
import threading
from collections.abc import Sequence

from fused_render import paths as _paths
from fused_render._view_url_codec import canonical_fs_path, normpath_for_shape
from fused_render.server.common import logger

# Long enough that a human really can browse to a folder, short enough that a
# dialog nobody ever answers (a forgotten window on another space, a wedged
# helper) fails the request instead of holding a threadpool worker forever.
# A module attribute so tests can shorten it.
_DIALOG_TIMEOUT_S = 300


class PickerUnavailable(RuntimeError):
    """This machine has no folder dialog the server can raise."""


class PickerBusy(RuntimeError):
    """A folder dialog is already open; a second modal must not be stacked."""


class PickerFailed(RuntimeError):
    """The dialog broke. NOT what a user cancelling looks like — see None."""


class DialogAbandoned(RuntimeError):
    """We stopped waiting, but the dialog is STILL ON SCREEN.

    Raised only by a backend that owns a modal it cannot take down: the
    AppKit main thread, and the Windows STA thread. `finished` is set when that
    dialog really does end, which is what lets `pick_directory` keep refusing new
    requests until then without wedging the picker forever.

    A child-process backend (osascript, zenity) never raises this: subprocess
    kills the child on timeout, so there is no dialog left and a plain
    PickerFailed is the honest answer.
    """

    def __init__(self, finished: threading.Event):
        super().__init__("the folder chooser was not answered in time")
        self.finished = finished


# ------------------------------------------------------------ backend selection


def _appkit_runloop_live() -> bool:
    """Whether this process is an AppKit app with a running run loop.

    The `sys.modules` check comes first and is not just an optimization: it means
    the server process NEVER imports AppKit merely to answer this question. Under
    `fused-render serve` AppKit is absent, and importing it there would drag in
    the whole Cocoa stack (and, on some builds, initialise things a plain CLI
    process has no business initialising) just to be told "no".
    """
    if sys.platform != "darwin" or "AppKit" not in sys.modules:
        return False
    try:
        app = sys.modules["AppKit"].NSApp()
        return bool(app is not None and app.isRunning())
    except Exception:  # noqa: BLE001 - any surprise from Cocoa means "no"
        return False


def _choose_backend(platform: str, environ, *, has_osascript: bool = True,
                    appkit_live: bool = False, has_pywin32: bool = True) -> str:
    """The backend name for a machine, or "" for none. Pure — see the module
    docstring for why each platform lands where it does."""
    if platform == "darwin":
        if appkit_live:
            return "appkit"
        return "osascript" if has_osascript else ""
    if platform.startswith("linux"):
        # No display means no dialog: a hosted or headless deploy must advertise
        # the capability as false rather than open something nobody can dismiss.
        if environ.get("DISPLAY") or environ.get("WAYLAND_DISPLAY"):
            return "linux"
    if platform == "win32":
        # The dialog is driven through pywin32, an optional install. Without
        # it the templates fall back to the in-page chooser.
        return "win32" if has_pywin32 else ""
    return ""


@functools.cache
def _has_pywin32() -> bool:
    from fused_render import _platform
    from fused_render.server import _win32_dirpicker

    return _platform.IS_WINDOWS and _win32_dirpicker.available()


@functools.cache
def _has_osascript() -> bool:
    # Cached: `available()` is read on every /api/config, which every page load
    # makes, and a PATH walk per request buys nothing — /usr/bin/osascript does
    # not come and go inside one process. The AppKit half is NOT cached: whether
    # a run loop is up is exactly the thing that can change.
    return shutil.which("osascript") is not None


def _backend() -> str:
    return _choose_backend(
        sys.platform,
        os.environ,
        has_osascript=_has_osascript(),
        appkit_live=_appkit_runloop_live(),
        has_pywin32=_has_pywin32(),
    )


def available() -> bool:
    """Whether `pick_directory` can actually raise a dialog on this machine.
    Reported to the browser as `/api/config`'s `native_dir_picker`."""
    return bool(_backend())


# ------------------------------------------------------------- macOS: AppKit


def _pick_appkit(start, title, *, files=False, types=None, multiple=False):
    from fused_render import menubar_pin

    try:
        # Not one `chooser` variable any more: only the file panel takes `types`,
        # and a folder panel handed one would be a keyword it has no meaning for.
        if not files:
            return menubar_pin.choose_directory(
                start=start, title=title, timeout=_DIALOG_TIMEOUT_S)
        return menubar_pin.choose_file(
            start=start, title=title, types=types, timeout=_DIALOG_TIMEOUT_S,
            multiple=multiple)
    except menubar_pin.PanelNotAnswered as exc:
        # The panel belongs to the AppKit main thread and there is nothing here
        # that could dismiss it, so this is not "the dialog failed" — it is "the
        # dialog is still up and we are no longer waiting".
        raise DialogAbandoned(exc.finished) from exc


# ---------------------------------------------------------- macOS: osascript


def _as_applescript_string(text: str) -> str:
    """An AppleScript string literal. A path can be user input, and an
    unescaped quote or backslash in one turns a single statement into two."""
    escaped = str(text).replace("\\", "\\\\").replace('"', '\\"')
    return f'"{escaped}"'


def _osascript_script(start, title, *, files=False, types=None,
                      multiple=False) -> str:
    """The `choose folder` / `choose file` one-liner. Separate from running it so
    a test can swap in a script that needs no human and still exercise the real
    subprocess.

    `choose file`'s own `default location` is a FOLDER either way — the verb is
    what changes, not the seed — so the two scripts differ by one word.

    `of type` is `choose file`'s only filter and takes a list of extensions (or
    UTIs), written immediately after the prompt. `choose folder` has no such
    clause, so it is emitted only for a file pick that was given types. Every
    item goes through the same escaper as the title: an extension arrives off
    the wire, and one holding a quote would otherwise close the list early.

    `multiple` adds `with multiple selections allowed`, after which `choose
    file` answers a LIST of aliases — and `POSIX path of` takes one alias, not a
    list, so the script becomes three statements: choose, then walk the list
    collecting POSIX paths, then return them joined. The join character is
    ASCII 30, the record separator: a POSIX name may hold a newline (only `/`
    and NUL are excluded), so a newline join would split such a name into two
    bogus paths, and 0x1E is a control character no file manager will put in
    a name. `_pick_osascript` splits on the same byte."""
    verb = "choose file" if files else "choose folder"
    parts = [verb + " with prompt ", _as_applescript_string(title)]
    if files and types:
        parts += [" of type {",
                  ", ".join(_as_applescript_string(t) for t in types),
                  "}"]
    if start:
        parts += [" default location POSIX file ", _as_applescript_string(start)]
    if files and multiple:
        parts += [" with multiple selections allowed"]
        return ("set chosen to (" + "".join(parts) + ")\n"
                "set found to {}\n"
                "repeat with f in chosen\n"
                "set end of found to POSIX path of f\n"
                "end repeat\n"
                "set AppleScript's text item delimiters to (character id 30)\n"
                "return found as text")
    return "POSIX path of (" + "".join(parts) + ")"


#: The byte a multi-pick's paths are joined on — see `_osascript_script`.
_RS = "\x1e"


def _pick_osascript(start, title, *, files=False, types=None, multiple=False):
    script = (_osascript_script(start, title, files=True, types=types,
                                multiple=multiple) if files
              else _osascript_script(start, title))
    try:
        proc = subprocess.run(
            ["osascript", "-e", script],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=_DIALOG_TIMEOUT_S,
        )
    except subprocess.TimeoutExpired as exc:
        # subprocess.run has already killed the child; say what happened rather
        # than letting the request look like a cancel.
        raise PickerFailed("the folder chooser was not answered in time") from exc
    except OSError as exc:
        raise PickerFailed(f"could not run osascript: {exc}") from exc
    if proc.returncode == 0:
        out = proc.stdout.decode("utf-8", "replace")
        out = out[:-1] if out.endswith("\n") else out
        if files and multiple:
            # Joined on ASCII 30 — see `_osascript_script`. Only osascript's
            # own trailing newline is removed; a path's own leading or
            # trailing whitespace is part of the path. An empty answer is a
            # cancel, same as the single-pick reading.
            return [item for item in out.split(_RS) if item] or None
        return out or None
    stderr = proc.stderr.decode("utf-8", "replace").strip()
    # -128 is AppleScript's "user cancelled". That is an answer, not a fault.
    if "-128" in stderr:
        return None
    raise PickerFailed(stderr or f"osascript exited with status {proc.returncode}")


# --------------------------------------------------------------------- Linux
# Lives with the platform's other native UI, behind the same `_backend` seam the
# supervisor uses, so this module holds no per-OS dialog code of its own. It
# raises OSError for "the dialog broke" and returns None for a cancel.


def _pick_linux(start, title, *, files=False, types=None, multiple=False):
    from fused_render.supervisor._linux.ui import pick_directory, pick_file

    if files:
        # `multiple` is NOT forwarded: the tray's dialog is single-pick, and a
        # second zenity/kdialog flag set is exactly what reusing it avoids
        # (see below). `_pick` wraps the one answer in a list, so a caller
        # that asked for several gets one per dialog on this platform —
        # which works, and is one click more rather than a different feature.
        # That function predates this one and takes no title or start: it is the
        # tray's own "open a file" dialog, and zenity/kdialog are given neither
        # there. Reused rather than reimplemented — a second zenity invocation
        # in this app is a second set of flags to keep right — with the one cost
        # named: it cannot tell a cancel from a broken dialog (both are None),
        # so a Linux file pick reads a failure as a cancel. The FOLDER path
        # below keeps the distinction, which is what `/api/fs/pick-folder`'s
        # in-page fallback needs and a file pick has no fallback to need.
        # `types` is the one thing it did grow, because a filter is a hint the
        # dialog shows rather than a second set of flags to keep right — and the
        # tray's own call passes none, so it is unchanged.
        return pick_file(types=types)
    return pick_directory(title=title, start=start)


# ------------------------------------------------------------------- Windows


def _win32_dialogs():
    """`(pick_directory, pick_file)` for Windows. The desktop supervisor's own
    dialogs (`supervisor/_win32/ui.py`) when that backend is present, so the
    tray and the server raise one implementation; `_win32_dirpicker.py`, the
    same two dialogs, when the server runs without it."""
    try:
        from fused_render.supervisor._win32.ui import pick_directory, pick_file
    except ImportError:
        from fused_render.server._win32_dirpicker import pick_directory, pick_file
    return pick_directory, pick_file


def _pick_win32(start, title, *, files=False, types=None, multiple=False):
    """The Windows shell dialog, on its own STA thread. `multiple` is not
    forwarded, for `_pick_linux`'s reason: `GetOpenFileNameW`'s multi-select
    answers a NUL-packed buffer with its own parsing rules, and `_pick` wraps
    the single answer in a list instead.

    `IFileDialog` pumps its own message loop and shell extensions need a
    single-threaded apartment, so it cannot run on a threadpool worker that
    something else may have CoInitialized differently. The claim in `_pick` is
    the single-dialog half of that discipline.
    """
    pick_directory, pick_file = _win32_dialogs()
    # The shell parses backslashes only; the app's paths are forward-slashed.
    if start:
        start = start.replace("/", "\\")

    cell = {}
    # Set by the dialog thread itself, whatever the outcome. On the timeout path
    # this is the ONLY thing that can tell anyone the modal has gone: nothing here
    # can dismiss an IFileDialog pumping its own message loop.
    finished = threading.Event()

    def run():
        try:
            # `pick_file` is the GetOpenFileNameW dialog and takes neither a
            # title nor a start; see `_pick_linux` for the same trade. It does
            # take `types`: that is one `Filter` string.
            cell["path"] = (pick_file(types=types) if files
                            else pick_directory(title=title, start=start))
        except BaseException as exc:  # noqa: BLE001 - carried to the caller below
            cell["error"] = exc
        finally:
            finished.set()

    thread = threading.Thread(target=run, daemon=True, name="fused-dir-dialog")
    thread.start()
    thread.join(_DIALOG_TIMEOUT_S)
    if thread.is_alive():
        raise DialogAbandoned(finished)
    if "error" in cell:
        raise cell["error"]
    return cell.get("path")


# A dict, not an if-chain, so a test can substitute one backend without
# monkeypatching platform detection as well.
_BACKENDS = {
    "appkit": _pick_appkit,
    "osascript": _pick_osascript,
    "linux": _pick_linux,
    "win32": _pick_win32,
}


# --------------------------------------------------------------- the one-dialog claim
# There is one screen, so this is necessarily module state.
#
# INVARIANT: at most one dialog is outstanding, and the claim on it is held by
# whoever can observe that dialog end. `_outstanding` is None when no dialog is
# up; otherwise it is an Event that becomes set when the outstanding dialog
# finishes. For a dialog we are still waiting on, that Event is one nobody sets —
# the waiter clears the slot itself when its wait returns. For a dialog we GAVE UP
# on, it is the dialog's own completion Event, so the claim clears when the modal
# really goes away and not a moment sooner.
#
# Both halves matter. Releasing on the timeout path stacks a second modal over the
# first, unanswered one — exactly what the claim exists to prevent. Never
# releasing wedges the picker for the rest of the process after a single
# unanswered dialog.
_state = threading.Lock()   # guards `_outstanding`; never held while a dialog is up
_outstanding: threading.Event | None = None


def _claim() -> threading.Event:
    """Claim the right to put a dialog up, or raise PickerBusy.

    Non-blocking by design: a second request must be REFUSED, not queued.
    Queuing would let a page fire two dialogs and then wait on the second for as
    long as the first stays open, which is indistinguishable from a hang.
    """
    global _outstanding
    with _state:
        if _outstanding is not None and not _outstanding.is_set():
            raise PickerBusy("a folder chooser is already open")
        _outstanding = threading.Event()
        return _outstanding


def _unclaim(claim: threading.Event, still_up: threading.Event | None) -> None:
    """Give the claim back. With `still_up`, the dialog outlived our wait, so the
    claim passes to it instead of being freed."""
    global _outstanding
    with _state:
        # Identity-checked: if something else already took the slot over (only
        # possible after we handed it away), leave it alone.
        if _outstanding is claim:
            _outstanding = still_up


def _forget_outstanding_dialog() -> None:
    """Drop any claim. For tests only — a real dialog is never forgotten, it
    finishes."""
    global _outstanding
    with _state:
        _outstanding = None


# ----------------------------------------------------------------- the entry point


def _canonical_absolute(chosen: str) -> str:
    """The form a picked folder is handed on in: canonical, and really absolute.

    Three steps, in this order and for three different reasons.

    `normpath` first: it is what drops the trailing slash AppleScript's `POSIX
    path of` puts on a folder, and collapses any `..` a backend hands back. On a
    Windows path it is also what makes every separator a backslash — so
    canonicalizing after it is the only order that catches them all.

    `canonical_fs_path` second. Every path above the OS in this app is
    forward-slashed: it is what a /view URL decodes to, what the runtime sends as
    X-Fused-Page, and what `/api/config` already applies this same call to for
    `calls_dir` with the same note attached. The shell and folder-picker.js's
    `parent`/`join` both assume it, so a backslashed path here would feed mixed
    separators into clone-destination naming and every /api/fs/* call after it.
    Conditional, not a blind replace: on POSIX a backslash is a legal filename
    character. A UNC path comes out as `//server/share/…`, the codec's form.

    The absolute test comes LAST, and classifies rather than asking the running
    OS. `posixpath.isabs("C:/Users/ada")` is False, and that is exactly the value
    a Windows server produces — so `os.path.isabs` alone would reject the real
    answer anywhere but Windows.
    """
    canonical = canonical_fs_path(normpath_for_shape(chosen))
    if not (os.path.isabs(canonical) or _paths.is_abs(canonical)):
        raise PickerFailed(
            f"the folder chooser answered a relative path: {canonical!r}")
    return canonical


def _pick(start: str | None, title: str, *, files: bool,
          types: Sequence[str] | None = None,
          multiple: bool = False) -> str | list[str] | None:
    """One dialog, folders or files, and everything that is the same either way.

    The claim, the abandoned-dialog handling, the cancel-is-an-answer rule and
    the canonicalisation are properties of raising a modal from this process,
    not of what the modal chooses — so `pick_directory` and `pick_file` are two
    words of difference over one body rather than two copies of it.

    `types` is a list of bare extensions ("png", "jpg") and only means anything
    to a FILE pick — a folder has no extension to match. `multiple` likewise:
    the answer is then a non-empty LIST of canonical paths (one, on a backend
    that can only pick one at a time), or None for a cancel.
    """
    noun = "file chooser" if files else "folder chooser"
    backend = _backend()
    if not backend:
        raise PickerUnavailable(
            f"this system has no {noun} the app can open")
    claim = _claim()
    still_up = None
    try:
        # `files` and `types` are passed only on a FILE pick, so a folder pick
        # calls every backend with exactly the two arguments it has always taken
        # — the signature this module's own tests stub, and one they should not
        # have to learn further arguments for to keep stubbing.
        chosen = (_BACKENDS[backend](start, title, files=True, types=types,
                                     multiple=multiple)
                  if files else _BACKENDS[backend](start, title))
    except DialogAbandoned as exc:
        # The dialog is still on screen. Hand it the claim (see _unclaim) so the
        # next request is refused while it is up and served once it closes.
        still_up = exc.finished
        logger.warning("%s (%s): abandoned, dialog still open", noun, backend)
        raise PickerFailed(str(exc)) from exc
    except (PickerBusy, PickerFailed, PickerUnavailable):
        raise
    except OSError as exc:
        raise PickerFailed(str(exc)) from exc
    finally:
        _unclaim(claim, still_up)
    if chosen is None:
        logger.info("%s (%s): cancelled", noun, backend)
        return None
    if multiple:
        # A backend that could only pick one answers a string; the contract
        # here is a list either way.
        paths = [chosen] if isinstance(chosen, str) else list(chosen)
        paths = [_canonical_absolute(path) for path in paths]
        logger.info("%s (%s): %d chosen", noun, backend, len(paths))
        return paths or None
    chosen = _canonical_absolute(chosen)
    logger.info("%s (%s): %s", noun, backend, chosen)
    return chosen


def pick_directory(start: str | None = None,
                   title: str = "Choose a folder") -> str | None:
    """Raise the OS folder dialog and return the chosen absolute path.

    None means the user cancelled. Raises PickerUnavailable (no dialog here),
    PickerBusy (one is already open) or PickerFailed (it broke). Blocks for as
    long as the dialog is up, so callers must be on a thread that may block —
    the endpoint is a sync `def` and therefore runs in the threadpool.
    """
    return _pick(start, title, files=False)


def pick_file(start: str | None = None,
              title: str = "Choose a file",
              types: Sequence[str] | None = None) -> str | None:
    """Raise the OS FILE dialog and return the chosen absolute path.

    Same contract as `pick_directory` above, and the same reason for existing:
    the app's UI runs in the user's real browser, which strips a picked file's
    path on purpose — so a page that needs a PATH (`/api/ai/image`'s `image`,
    `/api/ai/transcribe`'s `path`) has no way to get one from `<input
    type=file>` short of uploading a COPY of bytes that are already on this
    disk. This is the dialog raised by the process that already has filesystem
    authority, and the path never leaves it.

    `types` narrows the dialog to a list of bare extensions ("png", "jpg"): a
    caller that can read three formats should not be able to be handed a fourth
    in the first place. Each backend below expresses that its own way, which is
    why it is a list of extensions here rather than a filter string — this
    module owns the translation, not its callers.

    The filter is the dialog's half of the job and NOT the check: it does not
    reach a drag-drop, a typed filename, or the Linux backends that can only
    suggest. A caller still refuses what it cannot read, in its own words.
    None (the default) leaves the dialog showing everything, as it always has.
    """
    return _pick(start, title, files=True, types=types)


def pick_files(start: str | None = None,
               title: str = "Choose files",
               types: Sequence[str] | None = None) -> list[str] | None:
    """Raise the OS FILE dialog allowing several files, and return their
    absolute paths — a non-empty list, or None for a cancel.

    `pick_file` with the panel's multi-select on. On macOS (AppKit and
    osascript alike) the user shift/cmd-clicks as many as they like; the Linux
    backend picks one per dialog and answers a one-item list, so a
    caller written against this never has to branch on the platform — it only
    gets fewer per click there. Same claim, same timeout, same `types` filter.
    """
    return _pick(start, title, files=True, types=types, multiple=True)
