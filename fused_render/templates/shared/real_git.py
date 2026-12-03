"""Which git a built-in template may run — and "none" when the only one is
the xcode-select SHIM.

Every Mac ships `/usr/bin/git` whether or not Apple's Command Line Tools are
installed. Without them it is a shim that prints "xcode-select: note: No
developer tools were found, requesting install…", pops Apple's install dialog
and exits nonzero — once per call. `shutil.which("git")` finds it, so the
git and bundle templates used to run it and show its stderr as the refusal,
with the dialog opening again on every read.

The server answers the same question in `fused_render/shell/git_tools.py`
(`probe`, `missing`). A template may not import `fused_render` (SPEC PY-15:
the subprocess it runs in has PYTHONPATH stripped), so this is that module's
answer MIRRORED, stdlib only, with no spawn: the shim is compared by path,
never run, and a candidate counts when it is an executable file (the server's
probe also asks it for `--version`; a template re-exec'd per call cannot
afford that). KEEP IN SYNC BY HAND with git_tools.CANDIDATES / SHIM /
XCODE_SELECT_LINK / MISSING_MESSAGE.

Loaded BY PATH by its consumers (templates/git/ops.py, log.py, condition.py,
templates/bundle/reader.py), never imported by name.
"""
import os
import shutil
import sys

SHIM = "/usr/bin/git"
XCODE_SELECT_LINK = "/var/db/xcode_select_link"
CANDIDATES = (
    "/Library/Developer/CommandLineTools/usr/bin/git",
    "/Applications/Xcode.app/Contents/Developer/usr/bin/git",
    "/opt/homebrew/bin/git",
    "/usr/local/bin/git",
    "/opt/local/bin/git",
)

#: git_tools.MISSING_MESSAGE, word for word: one sentence wherever git is missing.
MISSING_MESSAGE = ("git isn't installed: macOS needs Apple's Command Line Tools "
                   "for it. Install them, then try again.")

#: The `fix` id a refusal carries (fused_render/fixes.py GIT): the page's
#: `_fusedFixAction("git")` turns it into the "Install git" button.
FIX = "git"


def _executable(path):
    return os.path.isfile(path) and os.access(path, os.X_OK)


def resolve():
    """An absolute path to a real git, or None when there is none.

    Off macOS: `which("git")`, as before — None there means no git at all,
    which the callers already report by their FileNotFoundError path (no
    shim to avoid, and the macOS sentence would be wrong). On macOS: PATH's
    git unless it is the shim; else the active developer dir's, then the
    known install places (a Dock-launched app has no Homebrew on PATH);
    else None — the shim alone is no git."""
    found = shutil.which("git")
    if sys.platform != "darwin":
        return found
    if found and os.path.realpath(found) != SHIM:
        return found
    paths = []
    try:
        paths.append(os.path.join(os.readlink(XCODE_SELECT_LINK), "usr", "bin", "git"))
    except OSError:
        pass
    paths.extend(CANDIDATES)
    for path in paths:
        if path != SHIM and _executable(path):
            return path
    return None
