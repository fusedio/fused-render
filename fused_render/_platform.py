"""The server's handle on `templates/shared/platutil.py`.

That file is the one copy of the platform seams (file locks, tree kill, detach
flags); it sits under `templates/shared` because the template backends cannot
import `fused_render`. It is loaded here by path, once, and re-exported."""
from __future__ import annotations

import importlib.util
import os

_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                     "templates", "shared", "platutil.py")
_spec = importlib.util.spec_from_file_location("fused_render_platutil", _PATH)
_mod = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_mod)

IS_WINDOWS = _mod.IS_WINDOWS
flock = _mod.flock
funlock = _mod.funlock
kill_tree = _mod.kill_tree
SIGKILL = _mod.SIGKILL
detach_kwargs = _mod.detach_kwargs
probe_pid = _mod.probe_pid
euid = _mod.euid
venv_python = _mod.venv_python
relpath_within = _mod.relpath_within
is_within = _mod.is_within
# CLI harness spawn on Windows (shim resolution, env, registry PATH, flags),
# per-shell command lines and Claude Code hook entries.
ShimError = _mod.ShimError
CommandLineTooLong = _mod.CommandLineTooLong
check_command_line = _mod.check_command_line
powershell_env = _mod.powershell_env
resolve_cli_shim = _mod.resolve_cli_shim
cli_argv = _mod.cli_argv
merge_env = _mod.merge_env
registry_path = _mod.registry_path
path_with = _mod.path_with
refresh_path_from_registry = _mod.refresh_path_from_registry
no_window_kwargs = _mod.no_window_kwargs
shell_kind = _mod.shell_kind
default_shell_kind = _mod.default_shell_kind
shell_quote = _mod.shell_quote
shell_join = _mod.shell_join
shell_command_line = _mod.shell_command_line
hook_entry = _mod.hook_entry
replace = _mod.replace
rename = _mod.rename
utf8_child_env = _mod.utf8_child_env
pid_alive = _mod.pid_alive
kill_group = _mod.kill_group
self_detach_kwargs = _mod.self_detach_kwargs
detach_self = _mod.detach_self
make_readonly = _mod.make_readonly
