import logging
import os
import threading

from AppKit import (
    NSApp,
    NSApplicationActivationPolicyAccessory,
    NSApplicationActivationPolicyProhibited,
    NSModalPanelWindowLevel,
    NSModalResponseOK,
    NSOpenPanel,
    NSWindowCollectionBehaviorCanJoinAllSpaces,
    NSWindowCollectionBehaviorFullScreenAuxiliary,
)
from Foundation import NSURL
from PyObjCTools import AppHelper

logger = logging.getLogger("fused_render")

# ---- open panels, callable from anywhere (PV-3) -----------------------------


def _prepare_app_for_modal() -> None:
    """Make this process able to own a key modal window.

    The panel must be able to become KEY or it orders out the moment it is
    focused. A source-run interpreter (no bundle) has activation policy
    Prohibited, whose windows can never be key — lift it to Accessory (key-able
    windows, no Dock icon, no space switch on activate). The packaged .app is
    already Regular and is left alone.
    """
    if NSApp.activationPolicy() == NSApplicationActivationPolicyProhibited:
        NSApp.setActivationPolicy_(NSApplicationActivationPolicyAccessory)
    NSApp.activateIgnoringOtherApps_(True)


def _float_panel_over_everything(panel) -> None:
    """A menu-bar app has no regular windows to key off, so float the panel
    above the frontmost app's windows — and let it join fullscreen-app spaces
    (the same FullScreenAuxiliary story as the popover, PV-5). Without both, the
    panel opens invisibly, or on the desktop space behind a fullscreen app."""
    panel.setLevel_(NSModalPanelWindowLevel)
    panel.setCollectionBehavior_(
        panel.collectionBehavior()
        | NSWindowCollectionBehaviorCanJoinAllSpaces
        | NSWindowCollectionBehaviorFullScreenAuxiliary
    )


def _run_open_panel_modal(*, title: str, prompt: str, files: bool,
                          directories: bool, start: str | None = None,
                          create_directories: bool = False,
                          types: list[str] | None = None,
                          multiple: bool = False) -> str | list[str] | None:
    """Run an NSOpenPanel to completion. MAIN THREAD ONLY.

    Returns the chosen path, or None when the user cancelled. With `multiple`
    the panel lets the user select several files and the answer is a LIST of
    paths (never empty — an OK with nothing chosen is read as a cancel), so a
    caller that asked for several never has to tell one string from one item.

    `types` is a list of bare extensions the panel will let the user choose;
    anything else is shown greyed out. `setAllowedFileTypes_` is soft-deprecated
    (macOS 12 prefers `allowedContentTypes`, which is UTTypes) but is still
    honoured on every macOS this app runs on, and it takes exactly the list of
    extensions the caller already has — a UTType hop would mean importing
    UniformTypeIdentifiers to say the same thing.
    """
    _prepare_app_for_modal()
    panel = NSOpenPanel.openPanel()
    panel.setCanChooseFiles_(files)
    panel.setCanChooseDirectories_(directories)
    panel.setAllowsMultipleSelection_(bool(multiple))
    panel.setCanCreateDirectories_(create_directories)
    if types:
        panel.setAllowedFileTypes_(list(types))
    panel.setTitle_(title)
    panel.setPrompt_(prompt)
    # A starting directory that does not exist would leave the panel wherever it
    # last was, silently; checking is cheaper than explaining that.
    if start and os.path.isdir(start):
        panel.setDirectoryURL_(NSURL.fileURLWithPath_(start))
    _float_panel_over_everything(panel)
    if panel.runModal() != NSModalResponseOK or panel.URL() is None:
        return None
    if multiple:
        paths = [url.path() for url in panel.URLs()]
        return paths or None
    return panel.URL().path()


def _run_directory_panel(start: str | None, title: str, prompt: str) -> str | None:
    """Folders only. MAIN THREAD ONLY — see `choose_directory`.

    `canCreateDirectories` is what makes this a real answer to "where should this
    go": the user can make the folder in the dialog instead of cancelling, going
    to Finder, and starting again.
    """
    return _run_open_panel_modal(
        title=title, prompt=prompt, files=False, directories=True,
        start=start, create_directories=True)


def _run_file_panel(start: str | None, title: str, prompt: str,
                    types: list[str] | None = None,
                    multiple: bool = False) -> str | list[str] | None:
    """Files only. MAIN THREAD ONLY — see `choose_file`.

    No `canCreateDirectories`, unlike `_run_directory_panel`: this panel picks
    something that already exists, and a New Folder button in it would offer a
    destination where none is being asked for.
    """
    return _run_open_panel_modal(
        title=title, prompt=prompt, files=True, directories=False,
        start=start, create_directories=False, types=types, multiple=multiple)


class PanelNotAnswered(TimeoutError):
    """`choose_directory` stopped waiting, and the panel may still be ON SCREEN.

    A TimeoutError still, so a caller that only cares that the wait ended keeps
    working. What it adds is `finished`: the panel runs on the AppKit main thread
    and nothing off that thread can dismiss it, so this Event — set when the panel
    block finally returns — is the only way anyone can learn the modal has gone.
    `server/dirpicker.py` needs that to hold its one-dialog claim for exactly as
    long as the panel is up, instead of releasing it over a live modal.
    """

    def __init__(self, message: str, finished: threading.Event):
        super().__init__(message)
        self.finished = finished


def _call_on_main_thread(fn) -> None:
    """Post `fn` to the AppKit main thread — the established hop (app.py uses it
    for the same reason). A named seam so a test can stand in for "runs
    elsewhere" without needing a run loop."""
    AppHelper.callAfter(fn)


def choose_directory(start: str | None = None, title: str = "Choose a folder",
                     prompt: str = "Choose", timeout: float = 300.0) -> str | None:
    """A folder-only NSOpenPanel, callable from ANY thread. Blocks the caller.

    Returns the chosen path, or None if the user cancelled. Raises whatever the
    panel raised, and `PanelNotAnswered` (a TimeoutError) if the answer never
    came — carrying the Event that reports when the still-open panel closes.

    Every AppKit call has to happen on the main thread, and the caller here is a
    uvicorn threadpool worker (the server runs on a daemon thread inside this
    same process — app.py's `_start_server_thread`). So the panel is posted with
    `callAfter`, the established hop, and the answer comes back through an Event
    and a result cell.

    The timeout is not paranoia: under `fused-render serve` there is no AppKit
    run loop at all, so a posted block is never delivered and an unbounded wait
    would hang the request for the life of the process. (`dirpicker` picks the
    osascript backend there for exactly that reason; this is the backstop for
    the case where the detection is wrong.)
    """
    return _on_the_main_thread(
        lambda: _run_directory_panel(start, title, prompt),
        timeout, "the folder chooser was not answered in time")


def choose_file(start: str | None = None, title: str = "Choose a file",
                prompt: str = "Choose", types: list[str] | None = None,
                timeout: float = 300.0,
                multiple: bool = False) -> str | list[str] | None:
    """A file-only NSOpenPanel, callable from ANY thread. Blocks the caller.

    Everything `choose_directory` says applies unchanged — the main-thread hop,
    the cancel, the timeout carrying the panel's own Event — because both go
    through `_on_the_main_thread`; only which panel runs differs.

    `types` narrows the panel to those extensions (see `_run_open_panel_modal`).
    Ahead of `timeout` in the signature because every caller in this app passes
    it by keyword, and it is a property of the dialog rather than of the wait.
    `multiple` makes the answer a list of paths — see the same function.
    """
    return _on_the_main_thread(
        lambda: _run_file_panel(start, title, prompt, types, multiple),
        timeout, "the file chooser was not answered in time")


def _on_the_main_thread(run_panel, timeout: float, not_answered: str) -> str | None:
    """Run `run_panel` on the AppKit main thread and hand back its answer.

    The shared half of `choose_directory`/`choose_file`: an NSOpenPanel is an
    NSOpenPanel, and the hop, the result cell, the inline case and the timeout
    are properties of calling AppKit from a uvicorn worker rather than of what
    the panel picks.
    """
    cell: dict = {}
    done = threading.Event()

    def run() -> None:
        try:
            cell["path"] = run_panel()
        except BaseException as exc:  # noqa: BLE001 - re-raised on the caller's thread
            cell["error"] = exc
        finally:
            done.set()

    if threading.current_thread() is threading.main_thread():
        # Already where AppKit wants us: posting would deadlock a caller that is
        # itself the run loop.
        run()
    else:
        _call_on_main_thread(run)
        if not done.wait(timeout):
            # `done` rides along: the panel is very possibly still on screen, and
            # this is the only handle anyone has on when it goes away.
            raise PanelNotAnswered(not_answered, done)
    if "error" in cell:
        raise cell["error"]
    return cell.get("path")
