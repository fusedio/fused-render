"""Coverage for fused_render/terminal_profiles.py: resolving the user's shell
into a spawn profile for the status-bar terminal.

Monkeypatches the platform facts (`os.environ["SHELL"]`, `sys.platform`)
rather than relying on the host's actual shell, so the whole matrix runs on
any CI box.
"""
import os
import sys

import pytest

from fused_render import terminal_profiles


def test_default_shell_when_unset(monkeypatch):
    monkeypatch.delenv("SHELL", raising=False)
    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.setattr(terminal_profiles, "executable", lambda p: True)
    profile = terminal_profiles.resolve_profile()
    assert profile is not None
    assert profile.shell == "/bin/bash"


def test_darwin_argv_carries_login_flag(monkeypatch):
    monkeypatch.setenv("SHELL", "/bin/zsh")
    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.setattr(terminal_profiles, "executable", lambda p: True)
    profile = terminal_profiles.resolve_profile()
    assert profile is not None
    assert profile.argv == ["/bin/zsh", "-l"]


def test_linux_argv_has_no_login_flag(monkeypatch):
    monkeypatch.setenv("SHELL", "/bin/zsh")
    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.setattr(terminal_profiles._wsl, "is_wsl", lambda **kw: False)
    monkeypatch.setattr(terminal_profiles, "executable", lambda p: True)
    profile = terminal_profiles.resolve_profile()
    assert profile is not None
    assert profile.argv == ["/bin/zsh"]


def test_wsl_argv_carries_login_flag(monkeypatch):
    # The WSL terminal is a login shell; ours must read the same profile files.
    monkeypatch.setenv("SHELL", "/bin/bash")
    monkeypatch.setattr(sys, "platform", "linux")
    # A Linux-under-WSL case: pin the seam flag too, or a Windows host takes
    # the Windows branch and answers with cmd.exe.
    monkeypatch.setattr(terminal_profiles._platform, "IS_WINDOWS", False)
    monkeypatch.setattr(terminal_profiles._wsl, "is_wsl", lambda **kw: True)
    monkeypatch.setattr(terminal_profiles, "executable", lambda p: True)
    profile = terminal_profiles.resolve_profile()
    assert profile is not None
    assert profile.argv == ["/bin/bash", "-l"]


def test_pythonhome_and_pythonpath_are_kept(monkeypatch):
    # The immediate Popen target for this profile is `sys.executable`
    # running `_pty_exec_helper.py`, not the shell itself. In a packaged
    # build that IS the bundled interpreter, which needs PYTHONHOME to find
    # its own runtime (see engine.py's documented failure mode) — scrubbing
    # it here, one process too early, would kill the helper before it ever
    # reaches execv. The scrub belongs in the helper, right before execv;
    # see test_pty_session.py's coverage of `_pty_exec_helper.main`.
    monkeypatch.setenv("SHELL", "/bin/bash")
    monkeypatch.setenv("PYTHONHOME", "/some/bundled/interpreter")
    monkeypatch.setenv("PYTHONPATH", "/some/bundled/site-packages")
    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.setattr(terminal_profiles, "executable", lambda p: True)
    profile = terminal_profiles.resolve_profile()
    assert profile is not None
    assert profile.env["PYTHONHOME"] == "/some/bundled/interpreter"
    assert profile.env["PYTHONPATH"] == "/some/bundled/site-packages"


def test_term_and_colorterm_are_set(monkeypatch):
    monkeypatch.setenv("SHELL", "/bin/bash")
    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.setattr(terminal_profiles, "executable", lambda p: True)
    profile = terminal_profiles.resolve_profile()
    assert profile is not None
    assert profile.env["TERM"] == "xterm-256color"
    assert profile.env["COLORTERM"] == "truecolor"


def test_non_executable_shell_falls_back_to_bin_bash(monkeypatch):
    """A SET but stale `$SHELL` (uninstalled, a path that never existed on
    this machine) must not read as "no terminal support" — it falls through
    to /bin/bash, the same fallback `claude_health.py:281` uses."""
    monkeypatch.setenv("SHELL", "/opt/nonexistent/shell")
    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.setattr(
        terminal_profiles, "executable",
        lambda p: p == "/bin/bash")
    profile = terminal_profiles.resolve_profile()
    assert profile is not None
    assert profile.shell == "/bin/bash"


def test_non_executable_shell_and_bash_fall_back_to_bin_sh(monkeypatch):
    monkeypatch.setenv("SHELL", "/opt/nonexistent/shell")
    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.setattr(
        terminal_profiles, "executable",
        lambda p: p == "/bin/sh")
    profile = terminal_profiles.resolve_profile()
    assert profile is not None
    assert profile.shell == "/bin/sh"


def test_none_when_no_shell_is_executable(monkeypatch):
    monkeypatch.setenv("SHELL", "/opt/nonexistent/shell")
    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.setattr(terminal_profiles, "executable", lambda p: False)
    assert terminal_profiles.resolve_profile() is None


@pytest.mark.parametrize("cwd_in, expect_fallback", [
    (None, True),
    ("/nonexistent/definitely/not/a/dir", True),
])
def test_cwd_falls_back_to_home_when_unusable(monkeypatch, cwd_in, expect_fallback):
    monkeypatch.setenv("SHELL", "/bin/bash")
    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.setattr(terminal_profiles, "executable", lambda p: True)
    profile = terminal_profiles.resolve_profile(cwd=cwd_in)
    assert profile is not None
    if expect_fallback:
        assert profile.cwd == os.path.expanduser("~")


def test_cwd_used_when_it_exists(monkeypatch, tmp_path):
    monkeypatch.setenv("SHELL", "/bin/bash")
    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.setattr(terminal_profiles, "executable", lambda p: True)
    profile = terminal_profiles.resolve_profile(cwd=str(tmp_path))
    assert profile is not None
    assert profile.cwd == str(tmp_path)


def test_an_inherited_fused_env_is_not_passed_to_the_shell(monkeypatch):
    """The `fused` wrapper only takes a canvas clone's env when FUSED_ENV is
    unset, so the server's own ambient value must not reach the shell (a
    custom clone's target IS unset)."""
    monkeypatch.setenv("SHELL", "/bin/bash")
    monkeypatch.setenv("FUSED_ENV", "prod")
    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.setattr(terminal_profiles, "executable", lambda p: True)
    profile = terminal_profiles.resolve_profile()
    assert profile is not None
    assert "FUSED_ENV" not in profile.env
