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

pytestmark = pytest.mark.skipif(sys.platform == "win32", reason="posix shells")

_BASE_PATH = "/usr/bin:/bin"


@pytest.fixture(autouse=True)
def _private_shim_root(monkeypatch, tmp_path):
    shim_tmp = tmp_path / "shimtmp"
    shim_tmp.mkdir()
    monkeypatch.setattr(tempfile, "gettempdir", lambda: str(shim_tmp))
    if hasattr(si, "_FALLBACK_ROOT"):
        monkeypatch.setattr(si, "_FALLBACK_ROOT", None)


def _fused_in(path):
    path.mkdir()
    exe = path / "fused"
    exe.write_text("#!/bin/sh\necho x\n")
    exe.chmod(exe.stat().st_mode | stat.S_IXUSR)
    return str(path)


def _layout(tmp_path, files):
    home = tmp_path / "home"
    home.mkdir()
    decoy = _fused_in(tmp_path / "decoy")
    wrapper = _fused_in(tmp_path / "wrapper")
    for name, body in files.items():
        (home / name).write_text(body.replace("@DECOY@", decoy))
    return str(home), decoy, wrapper


def _run(shell, home, wrapper, script):
    exe = shutil.which(shell)
    if exe is None:
        pytest.skip(f"{shell} is not installed")
    env = {"HOME": home, "TERM": "xterm-256color", "LANG": "C",
           "PATH": f"{wrapper}:{_BASE_PATH}" if wrapper else _BASE_PATH}
    if wrapper:
        env["FUSED_RENDER_FUSED_CLI_DIR"] = wrapper
    prof = si.integrate(TerminalProfile(shell=exe, argv=[exe, "-l"], env=env, cwd=home))
    done = subprocess.run([*prof.argv, "-i", "-c", script], env=prof.env, cwd=prof.cwd,
                          capture_output=True, text=True, timeout=30,
                          stdin=subprocess.DEVNULL)
    marks = dict(re.findall(r"(FR_\w+)=([^\n\x07\x1b\"]*)", done.stdout + done.stderr))
    assert "FR_FUSED" in marks, (done.stdout, done.stderr)
    return marks


_PREPEND = 'export PATH="@DECOY@:$PATH"\n'
_PREPEND_EMPTY = 'export PATH="@DECOY@:$PATH::/bin"\n'
_ZSH_PROMPT = r"""
(exit 7)
for f in $precmd_functions; do
  $f; r=$?
  print -r -- "FR_RC_$f=$r"
  (exit $r)
done
print -r -- "FR_FUSED=$(command -v fused)"
print -r -- "FR_PATH=$PATH"
"""
_BASH_PROMPT = r"""
for c in "${PROMPT_COMMAND[@]}"; do eval "$c"; done
echo "FR_FUSED=$(command -v fused)"
echo "FR_PATH=$PATH"
"""


def _wrapper_wins(marks, decoy, wrapper):
    entries = marks["FR_PATH"].split(":")
    assert marks["FR_FUSED"] == os.path.join(wrapper, "fused")
    assert entries[0] == wrapper
    assert entries.count(wrapper) == 1
    assert decoy in entries


@pytest.mark.parametrize("shell,rc", [
    ("zsh", ".zshrc"), ("zsh", ".zprofile"), ("zsh", ".zlogin"), ("zsh", ".zshenv"),
    ("bash", ".bash_profile"), ("bash", ".profile"),
])
def test_wrapper_wins_over_a_startup_file(tmp_path, shell, rc):
    home, decoy, wrapper = _layout(tmp_path, {rc: _PREPEND})
    script = _ZSH_PROMPT if shell == "zsh" else _BASH_PROMPT
    _wrapper_wins(_run(shell, home, wrapper, script), decoy, wrapper)


@pytest.mark.parametrize("shell,rc", [("zsh", ".zshrc"), ("bash", ".bash_profile")])
def test_without_the_env_var_path_is_left_alone(tmp_path, shell, rc):
    home, decoy, _wrapper = _layout(tmp_path, {rc: _PREPEND})
    script = _ZSH_PROMPT if shell == "zsh" else _BASH_PROMPT
    assert _run(shell, home, None, script)["FR_FUSED"] == os.path.join(decoy, "fused")


@pytest.mark.parametrize("shell,rc", [("zsh", ".zshrc"), ("bash", ".bash_profile")])
def test_an_empty_path_entry_is_kept(tmp_path, shell, rc):
    home, decoy, wrapper = _layout(tmp_path, {rc: _PREPEND_EMPTY})
    script = _ZSH_PROMPT if shell == "zsh" else _BASH_PROMPT
    marks = _run(shell, home, wrapper, script)
    _wrapper_wins(marks, decoy, wrapper)
    assert "" in marks["FR_PATH"].split(":")


@pytest.mark.parametrize("shell,rc,prompt", [
    ("zsh", ".zshrc", "for f in $precmd_functions; do $f; done\n"),
    ("bash", ".bash_profile", 'for c in "${PROMPT_COMMAND[@]}"; do eval "$c"; done\n'),
])
def test_a_later_path_edit_is_not_undone(tmp_path, shell, rc, prompt):
    home, decoy, wrapper = _layout(tmp_path, {rc: _PREPEND})
    script = (prompt + 'echo "FR_FIRST=$(command -v fused)"\n'
              + f'export PATH="{decoy}:$PATH"\n' + prompt
              + 'echo "FR_FUSED=$(command -v fused)"\n')
    marks = _run(shell, home, wrapper, script)
    assert marks["FR_FIRST"] == os.path.join(wrapper, "fused")
    assert marks["FR_FUSED"] == os.path.join(decoy, "fused")


def test_zsh_hooks_keep_the_exit_status(tmp_path):
    home, _decoy, wrapper = _layout(tmp_path, {".zshrc": _PREPEND})
    marks = _run("zsh", home, wrapper, _ZSH_PROMPT)
    codes = {k[len("FR_RC_"):]: v for k, v in marks.items() if k.startswith("FR_RC_")}
    assert codes.get("__fr_precmd_first") == "7"
    assert all(v == "7" for k, v in codes.items() if k != "__fr_precmd_last"), codes
