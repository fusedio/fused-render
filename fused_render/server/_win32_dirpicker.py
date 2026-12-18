"""The Windows shell's own folder and file choosers, for `server/dirpicker.py`.

Windows only at call time: pywin32 (`pythoncom`, `win32com.shell`, `win32gui`)
is imported inside each function, so this module imports anywhere. pywin32 is
optional; `available()` is what `dirpicker` asks before it advertises the
native picker, and a machine without it gets the in-page chooser instead.

The two dialogs are the ones the app shipped with before Windows support was
removed (D1359), carried over unchanged in behaviour. The caller
(`dirpicker._pick_win32`) owns the dedicated thread and the one-dialog claim;
CoInitialize / CoUninitialize bracket each call here.
"""
from __future__ import annotations

import importlib.util

# HRESULT_FROM_WIN32(ERROR_CANCELLED): what IFileDialog::Show returns when the
# user closes the dialog. The one failure that is not a failure.
_ERROR_CANCELLED = -2147023673  # 0x800704C7 as a signed 32-bit HRESULT


def available(find_spec=importlib.util.find_spec) -> bool:
    """Whether pywin32 is installed. `find_spec` is injectable; it is not
    imported here, because importing pythoncom on a server thread initialises
    COM for that thread as a side effect."""
    try:
        return all(find_spec(name) is not None
                   for name in ("pythoncom", "pywintypes", "win32com"))
    except (ImportError, ValueError):
        return False


def pick_file(types: list[str] | None = None) -> str | None:
    """Show the Open-file common dialog; the chosen path, or None on a cancel.

    `types` is a list of bare extensions to narrow the dialog to. `Filter` is a
    NUL-separated label/pattern pair list ended by a second NUL, patterns in
    one entry joined by semicolons. The narrow entry goes FIRST because the
    dialog opens on entry one; All files stays reachable behind it."""
    import pythoncom
    import pywintypes
    import win32con
    import win32gui

    globs = ";".join("*." + str(t).lstrip(".")
                     for t in (types or []) if str(t).strip("."))
    file_filter = (f"Allowed files\0{globs}\0All files\0*.*\0\0" if globs
                   else "All files\0*.*\0\0")
    pythoncom.CoInitialize()
    try:
        path, _filter_index, _flags = win32gui.GetOpenFileNameW(
            Filter=file_filter,
            Flags=win32con.OFN_FILEMUSTEXIST | win32con.OFN_PATHMUSTEXIST,
        )
    except pywintypes.error:
        return None
    finally:
        pythoncom.CoUninitialize()
    return path or None


def pick_directory(title: str = "Choose a folder", start: str | None = None) -> str | None:
    """Show the folder chooser; the chosen path, or None on a cancel. Raises
    OSError when the dialog itself broke.

    `IFileDialog` with `FOS_PICKFOLDERS`: the old common dialog has no folder
    mode, and `SHBrowseForFolder` is the cramped tree-only dialog with no
    address bar. This is the chooser Explorer shows.
    """
    import pythoncom
    import pywintypes
    from win32com.shell import shell, shellcon

    pythoncom.CoInitialize()
    try:
        dialog = pythoncom.CoCreateInstance(
            shell.CLSID_FileOpenDialog, None,
            pythoncom.CLSCTX_INPROC_SERVER, shell.IID_IFileOpenDialog)
        # FORCEFILESYSTEM as well as PICKFOLDERS: without it the dialog will
        # return a virtual shell folder (a library, "This PC") that has no
        # filesystem path, and GetDisplayName then fails.
        dialog.SetOptions(dialog.GetOptions()
                          | shellcon.FOS_PICKFOLDERS
                          | shellcon.FOS_FORCEFILESYSTEM
                          | shellcon.FOS_PATHMUSTEXIST)
        dialog.SetTitle(title)
        if start:
            # A starting folder is a nicety, never a reason to fail. The shell
            # parses backslashes only, and the app's paths are forward-slashed.
            try:
                dialog.SetFolder(shell.SHCreateItemFromParsingName(
                    start.replace("/", "\\"), None, shell.IID_IShellItem))
            except pywintypes.error:
                pass
        try:
            dialog.Show(0)
        except pywintypes.error as exc:
            if exc.args and exc.args[0] == _ERROR_CANCELLED:
                return None
            raise OSError(f"the folder chooser failed: {exc}") from exc
        item = dialog.GetResult()
        return item.GetDisplayName(shellcon.SIGDN_FILESYSPATH) or None
    except OSError:
        raise
    except pywintypes.error as exc:
        raise OSError(f"the folder chooser failed: {exc}") from exc
    finally:
        pythoncom.CoUninitialize()
