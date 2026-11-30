"""WSL: a Linux server whose desktop (and default browser) is on the Windows side.

Two things differ from plain Linux, both about that split:

- Opening a web address. `webbrowser.open` and `xdg-open` both end in `explorer.exe <url>` under WSL, and
  Explorer takes a URL whose query has an `=` for a path it cannot find: it opens the Documents folder
  instead of the browser (xdg-utils issue 242). A plain `http://127.0.0.1:1777/` gets through, which is why
  the app's own page opened while every sign-in address (Auth0's authorize URL, an OAuth connect) did not.
  `rundll32.exe url.dll,FileProtocolHandler <url>` hands the address to the Windows default browser whole;
  no shell reads it, so `&` and `=` need no quoting.
- Becoming root. `wsl.exe -u root` starts a root process in the same distro with no password: the Windows
  account owns the distro. That is what lets a button install a package (bots/chrome_install.py).

Stdlib only: the supervisor and the `_fused_login.py` child import it.
"""
from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
import webbrowser

# Where the Windows tools sit when the distro does not append the Windows PATH (`appendWindowsPath=false`).
WINDOWS_SYSTEM32 = "/mnt/c/Windows/System32"
BROWSER_NAME = "fused-render-wsl"
# The opener script `route_children` writes, and the name it is also linked under.
OPENER_NAME = "fused-render-open"
_registered = False


# The binfmt entry WSL registers to start a Windows .exe from Linux. It is there whatever the kernel is called.
_INTEROP_MARKERS = ("/proc/sys/fs/binfmt_misc/WSLInterop", "/proc/sys/fs/binfmt_misc/WSLInterop-late")


def is_wsl(env=None, release=None, platform=None, exists=None) -> bool:
    """Linux under WSL (1 or 2). Pure when every argument is passed.

    Neither of the first two signs is always there: a server started by systemd or through `sudo` has no
    `WSL_DISTRO_NAME`, and a custom kernel (`kernel=` in .wslconfig) need not say "microsoft". So the interop
    variable and the binfmt entry count too."""
    if not (sys.platform if platform is None else platform).startswith("linux"):
        return False
    env = os.environ if env is None else env
    release = os.uname().release if release is None else release
    if env.get("WSL_DISTRO_NAME") or env.get("WSL_INTEROP") or "microsoft" in release.lower():
        return True
    exists = os.path.exists if exists is None else exists
    return any(exists(marker) for marker in _INTEROP_MARKERS)


_DRIVE_RE = re.compile(r"/mnt/[a-z](?:/|$)", re.I)
_drive_mounts = None


def _windows_mounts(mounts_file="/proc/self/mounts") -> tuple:
    """Where the Windows drives are mounted (`/mnt/c`, or under whatever `automount.root` wsl.conf names):
    the drvfs mounts (WSL 1) and the 9p ones that name drvfs (WSL 2). Empty when the file cannot be read."""
    out = []
    try:
        with open(mounts_file, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                parts = line.split()
                if len(parts) < 4:
                    continue
                if parts[2] == "drvfs" or (parts[2] == "9p" and "aname=drvfs" in parts[3]):
                    # The kernel writes a space in a mount point as \040.
                    out.append(parts[1].replace("\\040", " ").rstrip("/"))
    except OSError:
        pass
    return tuple(m for m in out if m)


def on_windows_drive(path, mounts=None) -> bool:
    """Whether `path` is on a mounted Windows drive. Pure when `mounts` is passed."""
    global _drive_mounts
    if not path:
        return False
    if mounts is None:
        if _drive_mounts is None:
            _drive_mounts = _windows_mounts()
        mounts = _drive_mounts
    if any(path == m or path.startswith(m + "/") for m in mounts):
        return True
    return bool(_DRIVE_RE.match(path))


def linux_path(path=None, env=None, mounts=None) -> str:
    """`path` (default: this process's PATH) without the Windows-drive directories. Only call under WSL."""
    if path is None:
        path = (os.environ if env is None else env).get("PATH") or ""
    return os.pathsep.join(p for p in path.split(os.pathsep) if p and not on_windows_drive(p, mounts))


def which(name, path=None):
    """`shutil.which`, except that under WSL a program on a Windows drive is not an answer.

    WSL appends the Windows PATH to the Linux one, and drvfs marks every file executable. So an agent CLI
    installed on Windows only (npm's extensionless `copilot` shim next to `copilot.cmd`, the one VS Code's
    Copilot extension drops) was "found" from Linux, where it cannot run: its `node` is `node.exe`. The app
    then showed the agent as installed in a distro that has none. Off WSL this is `shutil.which` unchanged."""
    if not is_wsl():
        return shutil.which(name) if path is None else shutil.which(name, path=path)
    return shutil.which(name, path=linux_path(path))


def foreign(path) -> bool:
    """A path that names a Windows-side program, seen from WSL: not one this Linux server may adopt."""
    return is_wsl() and on_windows_drive(path)


def windows_exe(name, which=shutil.which, exists=os.path.exists, mounts=None):
    """Path of a Windows system tool (`rundll32.exe`, `wsl.exe`) as seen from Linux, or None.

    Off PATH it is looked for under `/mnt/c`, then under every mounted Windows drive: `automount.root` in
    wsl.conf moves the drives (`/c`), and Windows need not be on C:."""
    found = which(name)
    if found:
        return found
    fallback = f"{WINDOWS_SYSTEM32}/{name}"
    if exists(fallback):
        return fallback
    for mount in (_windows_mounts() if mounts is None else mounts):
        candidate = f"{mount}/Windows/System32/{name}"
        if exists(candidate):
            return candidate
    return None


def url_argv(url, which=shutil.which, exists=os.path.exists):
    """The command that opens `url` in the Windows default browser, or None: only http(s) goes this way
    (FileProtocolHandler would run a file or any registered scheme), and only when rundll32 is reachable."""
    if not isinstance(url, str) or not url.lower().startswith(("http://", "https://")):
        return None
    exe = windows_exe("rundll32.exe", which, exists)
    return [exe, "url.dll,FileProtocolHandler", url] if exe else None


def open_url(url) -> bool:
    """Open `url` in the Windows default browser. False = not handled (not http(s), no rundll32, or Windows
    interop is off and the .exe will not start): the caller falls back to what it did before."""
    argv = url_argv(url)
    if not argv:
        return False
    try:
        subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL, start_new_session=True)
    except OSError:
        return False
    return True


# A BROWSER that names one of these names no browser: each is a launcher for "the default one", and under WSL
# each ends in `explorer.exe <url>`. `wslview` (wslu, which its own docs say to put in BROWSER) runs
# explorer.exe by default; `xdg-open` does since xdg-utils 1.2; the Debian alternatives point at wslview
# where wslu is installed.
_NOT_A_CHOICE = frozenset({
    "explorer.exe", "explorer", "wslview", "xdg-open", "sensible-browser", "x-www-browser", "www-browser",
    "gnome-www-browser",
})


def browser_chosen(env=None) -> bool:
    """A `BROWSER` the person set that should stay in charge: one that names an actual browser. `explorer.exe`
    and the launchers that end in it (_NOT_A_CHOICE) do not count: that is the very route that shows the
    Documents folder for a sign-in address."""
    value = (os.environ if env is None else env).get("BROWSER") or ""
    names = [entry.split()[0].replace("\\", "/").rsplit("/", 1)[-1].lower()
             for entry in value.split(os.pathsep) if entry.strip()]
    # Our own opener (route_children) is not the person's choice either: it is this module's route.
    return any(name not in _NOT_A_CHOICE and name != OPENER_NAME for name in names)


class _WindowsBrowser(webbrowser.BaseBrowser):
    def open(self, url, new=0, autoraise=True):
        return open_url(url)


def use_windows_browser() -> bool:
    """Under WSL, make every `webbrowser.open` in this process try the Windows default browser first (what it
    cannot take falls through to the usual xdg-open). A `BROWSER` the person set stays in charge, unless it
    is `explorer.exe` (browser_chosen). Safe to call more than once. True when it is in place."""
    global _registered
    if not is_wsl() or browser_chosen():
        return False
    if _registered:
        return True
    _registered = True
    webbrowser.register(BROWSER_NAME, None, _WindowsBrowser(BROWSER_NAME), preferred=True)
    return True


def opener_script(rundll32, real_xdg_open) -> str:
    """The shell script behind `route_children`: an http(s) address goes to the Windows default browser,
    anything else to the real `xdg-open` (or fails like a missing one, exit 3)."""
    fallback = f'exec "{real_xdg_open}" "$@"' if real_xdg_open else "exit 3"
    return (
        "#!/bin/sh\n"
        "# Written by fused-render (_wsl.py). Under WSL, xdg-open hands a web address to explorer.exe, which\n"
        "# shows a folder for any address with a query. This hands it to the Windows default browser.\n"
        'case "$1" in\n'
        f'  http://*|https://*|HTTP://*|HTTPS://*) exec "{rundll32}" url.dll,FileProtocolHandler "$1" ;;\n'
        "esac\n"
        f"{fallback}\n"
    )


def route_children(bin_dir, env=None, which=shutil.which, exists=os.path.exists) -> bool:
    """Under WSL, make the programs this process SPAWNS open web addresses in the Windows browser too.

    `use_windows_browser` covers only Python's `webbrowser` in this process. A sign-in run by a CLI child
    (`claude auth login`, `gh auth login`, the other agents') opens its page itself, through `xdg-open` or
    `$BROWSER`, and so still ended in `explorer.exe <url>`: a folder window instead of the sign-in page.
    This writes one opener into `bin_dir` under two names, `xdg-open` and OPENER_NAME, puts `bin_dir` first
    on PATH and names the opener in BROWSER, so both routes reach it. A BROWSER the person set is left
    alone (browser_chosen). Never raises; False when not WSL, no rundll32, or the files cannot be written."""
    env = os.environ if env is None else env
    if not is_wsl(env):
        return False
    rundll32 = windows_exe("rundll32.exe", which, exists)
    if not rundll32:
        return False
    parts = [p for p in (env.get("PATH") or "").split(os.pathsep) if p and p != bin_dir]
    # The real one, looked up WITHOUT our own dir, so the opener never calls itself.
    real = which("xdg-open", path=os.pathsep.join(parts))
    script = opener_script(rundll32, real)
    try:
        os.makedirs(bin_dir, exist_ok=True)
        for name in ("xdg-open", OPENER_NAME):
            path = os.path.join(bin_dir, name)
            tmp = path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                f.write(script)
            os.chmod(tmp, 0o755)
            os.replace(tmp, path)
    except OSError:
        return False
    env["PATH"] = os.pathsep.join([bin_dir, *parts])
    if not browser_chosen(env):
        env["BROWSER"] = os.path.join(bin_dir, OPENER_NAME)
    return True
