"""The status-bar terminal puts the bundled `fused` wrapper first on PATH.

The server prepends `$FUSED_RENDER_FUSED_CLI_DIR` to the PATH it hands the
terminal, but the terminal starts a LOGIN shell whose startup files
(path_helper, `~/.local/bin`, pyenv ...) prepend their own dirs and let a
different `fused` win. These tests run the real shells through the shim the
way the terminal does, with a decoy `fused` that a startup file puts first.
"""
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile

import pytest

from fused_render import shell_integration as si
from fused_render.terminal_profiles import TerminalProfile

pytestmark = pytest.mark.skipif(
    sys.platform == "win32", reason="the bundled fused wrapper is a /bin/sh script"
)

_BASE_PATH = "/usr/bin:/bin"
_TIMEOUT = 30


@pytest.fixture(autouse=True)
def _private_shim_root(monkeypatch, tmp_path):
    shim_tmp = tmp_path / "shimtmp"
    shim_tmp.mkdir()
    monkeypatch.setattr(tempfile, "gettempdir", lambda: str(shim_tmp))
    monkeypatch.setattr(si, "_FALLBACK_ROOT", None)


def _fused_in(path):
    path.mkdir()
    exe = path / "fused"
    exe.write_text("#!/bin/sh\necho x\n")
    exe.chmod(exe.stat().st_mode | stat.S_IXUSR)
    return str(path)


def _layout(tmp_path, rc_name, rc_body):
    home = tmp_path / "home"
    home.mkdir()
    decoy = _fused_in(tmp_path / "decoy")
    wrapper = _fused_in(tmp_path / "wrapper")
    (home / rc_name).write_text(rc_body.replace("@DECOY@", decoy))
    return str(home), decoy, wrapper


def _profile(shell_name, home, wrapper, argv_tail):
    exe = shutil.which(shell_name)
    if exe is None:
        pytest.skip(f"{shell_name} is not installed")
    env = {
        "HOME": home,
        "PATH": f"{wrapper}:{_BASE_PATH}" if wrapper else _BASE_PATH,
        "TERM": "xterm-256color",
        "LANG": "C",
    }
    if wrapper:
        env["FUSED_RENDER_FUSED_CLI_DIR"] = wrapper
    prof = TerminalProfile(shell=exe, argv=[exe, *argv_tail], env=env, cwd=home)
    return si.integrate(prof)


def _run(prof, script):
    argv = [*prof.argv, "-i", "-c", script]
    done = subprocess.run(
        argv, env=prof.env, cwd=prof.cwd, capture_output=True, text=True,
        timeout=_TIMEOUT, stdin=subprocess.DEVNULL,
    )
    marks = {}
    # The hooks' OSC sequences share a line with the next marker, so search.
    for key, val in re.findall(r"(FR_\w+)=([^\n]*)", done.stdout + done.stderr):
        marks[key] = val
    assert "FR_FUSED" in marks, (done.stdout, done.stderr)
    return marks


# -- zsh ----------------------------------------------------------------------

_ZSH_RC = 'export PATH="@DECOY@:$PATH"\n'
# What a prompt does: run every precmd hook, carrying `$?` through the way zsh
# does between hooks, then report.
_ZSH_SCRIPT = r"""
(exit 7)
for f in $precmd_functions; do
  $f; r=$?
  print -r -- "FR_RC_$f=$r"
  (exit $r)
done
print -r -- "FR_FUSED=$(command -v fused)"
print -r -- "FR_PATH=$PATH"
print -r -- "FR_HOOKS=$precmd_functions"
"""


def _zsh(tmp_path, with_dir=True):
    home, decoy, wrapper = _layout(tmp_path, ".zshrc", _ZSH_RC)
    prof = _profile("zsh", home, wrapper if with_dir else None, ["-l"])
    return _run(prof, _ZSH_SCRIPT), decoy, wrapper


def test_zsh_pins_the_wrapper_first_once_startup_files_ran(tmp_path):
    marks, decoy, wrapper = _zsh(tmp_path)
    assert marks["FR_FUSED"] == os.path.join(wrapper, "fused")
    entries = marks["FR_PATH"].split(":")
    assert entries.count(wrapper) == 1
    assert entries[0] == wrapper
    assert decoy in entries  # the user's own PATH edit is kept, just not first


def test_zsh_pin_is_one_shot_and_keeps_the_exit_status(tmp_path):
    marks, _decoy, _wrapper = _zsh(tmp_path)
    assert "__fr_pin_fused" not in marks["FR_HOOKS"].split()
    assert "__fr_precmd_first" in marks["FR_HOOKS"].split()
    assert marks["FR_RC___fr_precmd_first"] == "7"
    assert marks["FR_RC___fr_pin_fused"] == "7"


def test_zsh_later_path_edit_is_not_undone(tmp_path):
    home, decoy, wrapper = _layout(tmp_path, ".zshrc", _ZSH_RC)
    prof = _profile("zsh", home, wrapper, ["-l"])
    script = (
        "for f in $precmd_functions; do $f; done\n"
        f'export PATH="{decoy}:$PATH"\n'
        "for f in $precmd_functions; do $f; done\n"
        'print -r -- "FR_FUSED=$(command -v fused)"\n'
    )
    assert _run(prof, script)["FR_FUSED"] == os.path.join(decoy, "fused")


def test_zsh_without_the_env_var_leaves_path_alone(tmp_path):
    marks, decoy, _wrapper = _zsh(tmp_path, with_dir=False)
    assert marks["FR_FUSED"] == os.path.join(decoy, "fused")


_EMPTY_ENTRY_RC = 'export PATH="@DECOY@:$PATH::/bin"\n'


def test_zsh_pin_keeps_an_empty_path_entry(tmp_path):
    home, decoy, wrapper = _layout(tmp_path, ".zshrc", _EMPTY_ENTRY_RC)
    prof = _profile("zsh", home, wrapper, ["-l"])
    marks = _run(prof, _ZSH_SCRIPT)
    entries = marks["FR_PATH"].split(":")
    assert entries[0] == wrapper
    assert entries.count(wrapper) == 1
    assert "" in entries  # the user's empty (cwd) entry is not dropped


# -- bash ---------------------------------------------------------------------

_BASH_RC = 'export PATH="@DECOY@:$PATH"\n'
_BASH_SCRIPT = r"""
echo "FR_FUSED=$(command -v fused)"
echo "FR_PATH=$PATH"
"""


def _bash(tmp_path, with_dir=True):
    home, decoy, wrapper = _layout(tmp_path, ".bash_profile", _BASH_RC)
    prof = _profile("bash", home, wrapper if with_dir else None, ["-l"])
    return _run(prof, _BASH_SCRIPT), decoy, wrapper


def test_bash_pins_the_wrapper_first_after_login_files(tmp_path):
    marks, decoy, wrapper = _bash(tmp_path)
    assert marks["FR_FUSED"] == os.path.join(wrapper, "fused")
    entries = marks["FR_PATH"].split(":")
    assert entries.count(wrapper) == 1
    assert entries[0] == wrapper
    assert decoy in entries


def test_bash_without_the_env_var_leaves_path_alone(tmp_path):
    marks, decoy, _wrapper = _bash(tmp_path, with_dir=False)
    assert marks["FR_FUSED"] == os.path.join(decoy, "fused")


def test_bash_pin_keeps_an_empty_path_entry(tmp_path):
    home, decoy, wrapper = _layout(tmp_path, ".bash_profile", _EMPTY_ENTRY_RC)
    prof = _profile("bash", home, wrapper, ["-l"])
    marks = _run(prof, _BASH_SCRIPT)
    entries = marks["FR_PATH"].split(":")
    assert entries[0] == wrapper
    assert entries.count(wrapper) == 1
    assert "" in entries
