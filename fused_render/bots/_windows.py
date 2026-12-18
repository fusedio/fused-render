"""The bots' Windows-only pieces (browser.py, bot.py and tools.py dispatch here).

Pure where it can be: every function takes its inputs (env, listdir, which) so
the Linux suite exercises the Windows answers without a Windows machine.
"""
from __future__ import annotations

import os
import re

_VERSION_DIR = re.compile(r"^(\d+)\.\d+\.\d+\.\d+$")


def chrome_major_version(chrome: str, listdir=os.listdir) -> str:
    """The browser's major version, read from the versioned folder beside the
    executable (`Application\\126.0.6478.127\\`). `chrome.exe --version` prints
    nothing on Windows and opens a window instead, so it is never run there.
    "" when no such folder exists."""
    try:
        names = listdir(os.path.dirname(chrome) or ".")
    except OSError:
        return ""
    majors = [int(m.group(1)) for m in map(_VERSION_DIR.match, names) if m]
    return str(max(majors)) if majors else ""


def user_agent(chrome: str, listdir=os.listdir) -> str:
    """A headed Chrome's user agent for the headless one (browser.py
    `_clean_user_agent`): Windows-shaped, so it agrees with what the page's
    `navigator.platform` says."""
    ver = (chrome_major_version(chrome, listdir) or "0") + ".0.0.0"
    return ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
            f"(KHTML, like Gecko) Chrome/{ver} Safari/537.36")


def chrome_user_data_dirs(env=None, join=os.path.join) -> list:
    """Where the person's own browsers keep their profiles, Chrome first then
    Edge (bot.py "start from my Chrome profile"). Skips roots `env` lacks."""
    env = os.environ if env is None else env
    local = env.get("LOCALAPPDATA")
    if not local:
        return []
    return [join(local, "Google", "Chrome", "User Data"),
            join(local, "Microsoft", "Edge", "User Data")]


#: Said wherever a Windows profile copy is offered or made. Chrome 127+ binds
#: its cookie key to the installed browser (app-bound encryption), so a copied
#: profile opens with history, bookmarks and extensions but signed out.
PROFILE_COPY_NOTE = ("On Windows, Chrome ties saved sign-ins to the browser they were made in, "
                     "so this bot's copy starts signed out: sign in once in the bot's own window.")


def bot_shells(env=None, which=None, exists=os.path.exists, join=os.path.join) -> list:
    """The shells a bot's terminal may be (bot.py `bot_shells`), best first:
    PowerShell 7 when installed, then Windows PowerShell (always present).
    Only these: the terminal tools wait on the command-finished marker
    (OSC 133;D) that `shell_integration` installs, and on Windows it knows
    PowerShell alone (Git Bash's `bash.exe` gets no hooks, so a command in it
    would never be seen to finish)."""
    import shutil
    env = os.environ if env is None else env
    which = shutil.which if which is None else which
    out = []
    for name in ("pwsh", "powershell"):
        p = which(name)
        if p:
            out.append(p)
    root = env.get("SystemRoot") or env.get("SYSTEMROOT") or r"C:\Windows"
    builtin = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    if exists(builtin):
        out.append(builtin)
    seen: set = set()
    return [p for p in out if not (p.lower() in seen or seen.add(p.lower()))]
