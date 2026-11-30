"""The core runtime's Windows answers, outside the seam itself (which is
tests/test_platform_windows.py): the entry-point setup, the `fused` wrapper,
the share-upload runner, the check-ignore reader, log rotation, the canvas
writer lock and a few one-line degrades.

Windows branches are exercised on Linux with injected inputs or a flipped
`_platform.IS_WINDOWS`; what needs real Windows is marked `windows_only` and
runs in the `test-python-windows` CI job.
"""
import asyncio
import logging
import os
import subprocess
import sys
import threading
import time

import pytest

from fused_render import _platform, _windows_process, fusedcli

windows_only = pytest.mark.skipif(sys.platform != "win32", reason="exercises real Windows")
REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


# ---- _windows_process: UTF-8 restart ---------------------------------------

def _reexec(**over):
    kw = dict(windows=True, utf8_mode=0, env={}, executable=r"C:\py\python.exe",
              orig_argv=[r"C:\py\python.exe", "-m", "fused_render.cli", "serve", "--port", "9"])
    kw.update(over)
    return _windows_process.utf8_reexec_argv(**kw)


def test_utf8_restart_reruns_the_same_invocation_with_x_utf8():
    assert _reexec() == [r"C:\py\python.exe", "-X", "utf8", "-m", "fused_render.cli",
                         "serve", "--port", "9"]
    # pip's launcher runs `python fused-render.exe serve`: argv[0] as typed is
    # replaced by the real interpreter, the rest is kept, flags included.
    assert _reexec(orig_argv=["python", "-I", r"C:\v\Scripts\fused-render.exe", "serve"]) == [
        r"C:\py\python.exe", "-X", "utf8", "-I", r"C:\v\Scripts\fused-render.exe", "serve"]


@pytest.mark.parametrize("over", [
    {"windows": False},                       # not Windows
    {"utf8_mode": 1},                         # already UTF-8: also what stops a restart loop
    {"env": {"PYTHONUTF8": "1"}},             # the user chose (ignored under -I: still theirs)
    {"env": {"PYTHONUTF8": "0"}},
    {"env": {"FUSED_RENDER_UTF8_REEXEC": "0"}},
    {"executable": ""},
    {"orig_argv": []},
])
def test_utf8_restart_is_skipped(over):
    assert _reexec(**over) is None


class _Child:
    _handle = 1234

    def __init__(self, codes):
        self._codes = list(codes)

    def wait(self):
        code = self._codes.pop(0)
        if isinstance(code, BaseException):
            raise code
        return code


def test_run_in_utf8_mode_passes_the_exit_code_on_and_sets_the_env():
    seen = {}

    def popen(argv, env):
        seen["argv"], seen["env"] = argv, env
        return _Child([3])

    jobs = []
    code = _windows_process.run_in_utf8_mode(["py", "-X", "utf8"], env={"A": "b"}, popen=popen,
                                             make_job=lambda h: jobs.append(h) or "job")
    assert code == 3
    assert seen["env"] == {"A": "b", "PYTHONUTF8": "1"}
    assert jobs == [1234]  # the stand-in was put in the kill-on-close job


def test_run_in_utf8_mode_keeps_waiting_through_ctrl_c():
    child = _Child([KeyboardInterrupt(), KeyboardInterrupt(), 0])
    assert _windows_process.run_in_utf8_mode(["py"], env={}, popen=lambda a, env: child,
                                             make_job=lambda h: None) == 0


def test_run_in_utf8_mode_falls_back_when_it_cannot_spawn_or_make_a_job():
    def no_spawn(argv, env):
        raise OSError("nope")

    assert _windows_process.run_in_utf8_mode(["py"], env={}, popen=no_spawn) is None

    def no_job(handle):
        raise OSError("no job objects today")

    assert _windows_process.run_in_utf8_mode(["py"], env={}, popen=lambda a, env: _Child([7]),
                                             make_job=no_job) == 7


def test_prepare_exits_with_the_stand_ins_code(monkeypatch):
    monkeypatch.setattr(_windows_process, "utf8_reexec_argv", lambda **kw: ["py", "-X", "utf8"])
    monkeypatch.setattr(_windows_process, "run_in_utf8_mode", lambda argv: 5)
    with pytest.raises(SystemExit) as exc:
        _windows_process.prepare(long_running=True)
    assert exc.value.code == 5


def test_prepare_carries_on_in_process_when_the_restart_cannot_start(monkeypatch):
    monkeypatch.setattr(_windows_process, "_reconfigure_stdio", lambda: None)
    monkeypatch.setattr(_windows_process, "utf8_reexec_argv", lambda **kw: ["py"])
    monkeypatch.setattr(_windows_process, "run_in_utf8_mode", lambda argv: None)
    monkeypatch.setattr(_windows_process, "no_window_wanted", lambda **kw: False)
    _windows_process.prepare(long_running=True)  # returns


def test_prepare_never_restarts_a_short_command(monkeypatch):
    monkeypatch.setattr(_windows_process, "_reconfigure_stdio", lambda: None)
    monkeypatch.setattr(_windows_process, "utf8_reexec_argv",
                        lambda **kw: pytest.fail("a short command must not restart"))
    monkeypatch.setattr(_windows_process, "no_window_wanted", lambda **kw: False)
    _windows_process.prepare(long_running=False)


def test_prepare_decides_the_restart_before_it_sets_pythonutf8(monkeypatch):
    """`utf8_reexec_argv` asks whether the USER set PYTHONUTF8; prepare's own
    default for children must not answer that question for them."""
    monkeypatch.setenv("PYTHONUTF8", "placeholder")  # so teardown restores whatever was there
    monkeypatch.delenv("PYTHONUTF8")
    monkeypatch.setattr(_windows_process, "_reconfigure_stdio", lambda: None)
    monkeypatch.setattr(_platform._mod, "IS_WINDOWS", True)
    monkeypatch.setattr(_windows_process, "no_window_wanted", lambda **kw: False)
    seen = {}

    def reexec(**kw):
        seen["at_decision"] = kw["env"].get("PYTHONUTF8")
        return None

    monkeypatch.setattr(_windows_process, "utf8_reexec_argv", reexec)
    _windows_process.prepare(long_running=True)
    assert seen["at_decision"] is None
    assert os.environ["PYTHONUTF8"] == "1"  # and every later child inherits it


def test_cli_main_runs_the_windows_setup_only_on_windows(monkeypatch):
    from fused_render import cli

    calls = []
    monkeypatch.setattr(_windows_process, "prepare", lambda **kw: calls.append(kw))
    monkeypatch.setattr(cli, "_run_diagnose", lambda args: None)
    monkeypatch.setattr(cli, "_run_serve", lambda args: None)
    monkeypatch.setattr(sys, "argv", ["fused-render", "diagnose"])
    monkeypatch.setattr(cli._platform, "IS_WINDOWS", False)
    cli.main()
    assert calls == []
    monkeypatch.setattr(cli._platform, "IS_WINDOWS", True)
    cli.main()
    monkeypatch.setattr(sys, "argv", ["fused-render", "--port", "9"])
    cli.main()
    assert calls == [{"long_running": False}, {"long_running": True}]


# ---- _windows_process: no console windows ----------------------------------

def test_no_window_policy_is_for_a_server_without_a_console():
    wanted = _windows_process.no_window_wanted
    assert not wanted(windows=False, env={}, has_console_window=lambda: False)
    assert wanted(windows=True, env={}, has_console_window=lambda: False)
    assert not wanted(windows=True, env={}, has_console_window=lambda: True)  # a terminal: share it
    assert wanted(windows=True, env={_windows_process.DESKTOP_INSTANCE_ENV: "x"},
                  has_console_window=lambda: True)

    def cannot_tell():
        raise OSError("no kernel32")

    assert not wanted(windows=True, env={}, has_console_window=cannot_tell)


def test_no_window_policy_adds_the_flag_but_respects_a_spawn_s_own_console_choice():
    seen = []

    class Popen:
        def __init__(self, *args, **kwargs):
            seen.append(kwargs.get("creationflags"))

    assert _windows_process.install_no_window_policy(Popen) is True
    assert _windows_process.install_no_window_policy(Popen) is True  # idempotent: one wrapper
    Popen(["git"])
    Popen(["git"], creationflags=0x200)
    Popen(["x"], creationflags=0x8)     # DETACHED_PROCESS: excludes CREATE_NO_WINDOW
    Popen(["x"], creationflags=0x10)    # CREATE_NEW_CONSOLE: wants a window
    assert seen == [0x08000000, 0x08000200, 0x8, 0x10]


@windows_only
def test_real_utf8_restart_runs_in_utf8_mode_and_returns_the_exit_code():
    code = ("import sys\n"
            "from fused_render import _windows_process as w\n"
            "argv = w.utf8_reexec_argv(windows=True, utf8_mode=sys.flags.utf8_mode, env={},\n"
            "                          executable=sys.executable, orig_argv=sys.orig_argv)\n"
            "if argv is not None:\n"
            "    sys.exit(w.run_in_utf8_mode(argv))\n"
            "print(sys.flags.utf8_mode, flush=True)\n"
            "sys.exit(7)\n")
    env = {k: v for k, v in os.environ.items() if k != "PYTHONUTF8"}
    out = subprocess.run([sys.executable, "-c", code], env=env, cwd=REPO, capture_output=True,
                         text=True, encoding="utf-8", timeout=120)
    assert out.stdout.strip() == "1", out.stderr
    assert out.returncode == 7


@windows_only
def test_real_killing_the_first_process_takes_the_restarted_one_with_it(tmp_path):
    pidfile = tmp_path / "pid"
    code = ("import os, sys, time\n"
            "from fused_render import _windows_process as w\n"
            "argv = w.utf8_reexec_argv(windows=True, utf8_mode=sys.flags.utf8_mode, env={},\n"
            "                          executable=sys.executable, orig_argv=sys.orig_argv)\n"
            "if argv is not None:\n"
            "    sys.exit(w.run_in_utf8_mode(argv))\n"
            "open(sys.argv[1], 'w', encoding='utf-8').write(str(os.getpid()))\n"
            "time.sleep(120)\n")
    env = {k: v for k, v in os.environ.items() if k != "PYTHONUTF8"}
    first = subprocess.Popen([sys.executable, "-c", code, str(pidfile)], env=env, cwd=REPO)
    try:
        deadline = time.monotonic() + 60
        while not (pidfile.exists() and pidfile.read_text(encoding="utf-8")) and time.monotonic() < deadline:
            time.sleep(0.05)
        second = int(pidfile.read_text(encoding="utf-8"))
        assert second != first.pid and _platform.pid_alive(second)
        first.kill()  # TerminateProcess: no chance to clean up
        first.wait(30)
        deadline = time.monotonic() + 30
        while _platform.pid_alive(second) and time.monotonic() < deadline:
            time.sleep(0.05)
        assert not _platform.pid_alive(second)
    finally:
        first.kill()


def test_asyncio_subprocess_works_on_the_loop_uvicorn_picks():
    """`asyncio.create_subprocess_exec` needs the Proactor loop on Windows (a
    Selector loop raises NotImplementedError there); the server (agent_oneshot
    and friends) depends on uvicorn choosing it for our config. Runs on every
    OS; the Windows CI job is where it can fail."""
    import uvicorn

    from fused_render.logs import uvicorn_fast_kwargs

    config = uvicorn.Config(lambda scope, receive, send: None, **uvicorn_fast_kwargs())
    if not hasattr(config, "get_loop_factory"):
        pytest.skip("this uvicorn sets the loop policy instead of handing out a factory")
    factory = config.get_loop_factory()
    if sys.platform == "win32":
        assert factory is asyncio.ProactorEventLoop

    async def run():
        proc = await asyncio.create_subprocess_exec(
            sys.executable, "-c", "print('hi')", stdout=asyncio.subprocess.PIPE)
        out, _ = await proc.communicate()
        return out.strip()

    with asyncio.Runner(loop_factory=factory) as runner:
        assert runner.run(run()) == b"hi"


# ---- the fused wrapper ------------------------------------------------------

def test_split_override_keeps_windows_backslashes():
    split = fusedcli._split_override
    assert split(r'C:\tools\fused.exe', windows=True) == [r"C:\tools\fused.exe"]
    assert split(r'"C:\Program Files\uv\uv.exe" run fused', windows=True) == [
        r"C:\Program Files\uv\uv.exe", "run", "fused"]
    # POSIX is the POSIX lexer, as it always was.
    assert split("/opt/my\\ app/py -m fused", windows=False) == ["/opt/my app/py", "-m", "fused"]
    assert split("uv run fused") == ["uv", "run", "fused"]


def test_msys_path():
    assert fusedcli._msys_path(r"C:\Users\me\Fused\canvas") == "/c/Users/me/Fused/canvas"
    assert fusedcli._msys_path("D:/x/") == "/d/x"
    assert fusedcli._msys_path(r"\\srv\share\x") is None


def _cmd_text(**over):
    kw = dict(cli=fusedcli.FusedCli([r"C:\py\python.exe", r"C:\app\_fused_cli.py"], False),
              env_name="unstable", serve_python=r"C:\py 100%\python.exe",
              bases=[r"C:\Users\me\Fused\canvas"])
    kw.update(over)
    return fusedcli._wrapper_text_cmd(**kw)


def test_cmd_wrapper_is_a_scoped_batch_file_ending_in_the_cli():
    text = _cmd_text()
    lines = text.split("\r\n")
    assert text.endswith("\r\n") and "\n" not in text.replace("\r\n", "")
    assert lines[0] == "@echo off"
    assert "setlocal" in lines  # nothing leaks into an interactive cmd session
    # The CLI is the LAST line, so its exit code is the script's.
    assert lines[-2] == r'"C:\py\python.exe" "C:\app\_fused_cli.py" %*'
    # A literal % in a baked path is doubled, or cmd would expand it.
    assert r'set "OPENFUSED_APP_SERVE_PYTHON=C:\py 100%%\python.exe"' in text
    assert "PYTHONHOME" not in text


def test_cmd_wrapper_takes_fused_env_from_the_clone_then_the_default():
    text = _cmd_text()
    prefix = "C:\\Users\\me\\Fused\\canvas\\prod\\"
    assert (f'if /i "%_fused_cwd:~0,{len(prefix)}%"=="{prefix}" set "FUSED_ENV=prod"') in text
    custom = "C:\\Users\\me\\Fused\\canvas\\custom\\"
    assert f'=="{custom}" set "_fused_custom=1"' in text
    lines = text.split("\r\n")
    default = next(i for i, l in enumerate(lines) if l.endswith('set "FUSED_ENV=unstable"')
                   and "_fused_cwd" not in l)
    # Every clone test comes before the default, and every assignment is
    # guarded: an explicit FUSED_ENV always wins.
    assert all("_fused_cwd:~0" not in l for l in lines[default:])
    assert all(l.startswith("if not defined FUSED_ENV") for l in lines if 'set "FUSED_ENV=' in l)


def test_cmd_wrapper_custom_default_and_external_cli():
    text = _cmd_text(env_name=fusedcli.CUSTOM_WORKBENCH_ENV,
                     cli=fusedcli.FusedCli([r"C:\x\uv.exe", "run", "fused"], True))
    lines = text.split("\r\n")
    # A custom default leaves FUSED_ENV unset outside a clone.
    assert not [l for l in lines if 'set "FUSED_ENV=' in l and "_fused_cwd" not in l]
    assert "set PYTHONHOME=" in lines and "set PYTHONPATH=" in lines
    assert lines[-2] == r'"C:\x\uv.exe" "run" "fused" %*'


@pytest.fixture
def cli_home(monkeypatch, tmp_path):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.setenv("PATH", os.environ.get("PATH", ""))
    monkeypatch.delenv(fusedcli.CLI_DIR_ENV, raising=False)
    monkeypatch.setattr(fusedcli, "fused_cli",
                        lambda: fusedcli.FusedCli([sys.executable, "-c", "print('ran')"], False))
    monkeypatch.setattr(fusedcli, "_app_serve_python", lambda: sys.executable)
    return tmp_path


def test_export_writes_one_wrapper_on_posix(cli_home, monkeypatch):
    monkeypatch.setattr(fusedcli._platform, "IS_WINDOWS", False)
    bin_dir = fusedcli.export_fused_cli_env()
    assert sorted(os.listdir(bin_dir)) == ["fused"]


def test_export_writes_both_wrappers_on_windows(cli_home, monkeypatch):
    monkeypatch.setattr(fusedcli._platform, "IS_WINDOWS", True)
    bin_dir = fusedcli.export_fused_cli_env()
    # `fused.cmd` for cmd.exe / PowerShell / CreateProcess, and the sh script
    # for Git Bash (which does not look for .cmd): npm's own shim layout.
    assert sorted(os.listdir(bin_dir)) == ["fused", "fused.cmd"]
    with open(os.path.join(bin_dir, "fused.cmd"), encoding="utf-8", newline="") as f:
        cmd = f.read()
    assert cmd.startswith("@echo off\r\n") and cmd.rstrip().endswith("%*")
    with open(os.path.join(bin_dir, "fused"), encoding="utf-8", newline="") as f:
        sh = f.read()
    assert sh.startswith("#!/bin/sh\n") and "\r" not in sh


def test_the_sh_wrapper_on_windows_matches_git_bash_paths(monkeypatch):
    monkeypatch.setattr(fusedcli, "_clone_bases", lambda: [r"C:\Users\me\Fused\canvas"])
    posix = "\n".join(fusedcli._clone_env_lines())
    msys = "\n".join(fusedcli._clone_env_lines(msys=True))
    assert "/c/Users/me/Fused/canvas/prod/*) FUSED_ENV=prod" in msys
    assert "/c/Users/me" not in posix


def test_mcp_inspect_prefers_the_cmd_wrapper_when_there_is_one(tmp_path, monkeypatch):
    import importlib.util

    path = os.path.join(REPO, "fused_render", "templates", "mcp", "inspect_app.py")
    spec = importlib.util.spec_from_file_location("inspect_app_under_test", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    monkeypatch.setattr(mod, "_shared_import", lambda module, name: (lambda: str(tmp_path)))
    assert mod._fused_cli() == ""
    (tmp_path / "fused").write_text("#!/bin/sh\n", encoding="utf-8")
    assert mod._fused_cli() == str(tmp_path / "fused")
    (tmp_path / "fused.cmd").write_text("@echo off\r\n", encoding="utf-8")
    assert mod._fused_cli() == str(tmp_path / "fused.cmd")


@windows_only
def test_real_fused_wrapper_launches_from_cmd_and_powershell(cli_home, monkeypatch):
    probe = cli_home / "probe.py"
    probe.write_text("import os, sys\n"
                     "print(os.environ.get('FUSED_ENV'), sys.argv[1:])\n"
                     "sys.exit(3)\n", encoding="utf-8")
    monkeypatch.setattr(fusedcli, "fused_cli",
                        lambda: fusedcli.FusedCli([sys.executable, str(probe)], False))
    monkeypatch.delenv("FUSED_ENV", raising=False)
    bin_dir = fusedcli.export_fused_cli_env()
    env = {**os.environ, "PATH": bin_dir + os.pathsep + os.environ["PATH"]}
    want = f"{fusedcli.workbench_env()} ['a b', 'c']"
    # Through cmd.exe by name (PATHEXT finds fused.cmd), arguments intact, and
    # the CLI's exit code is the wrapper's.
    out = subprocess.run(["cmd", "/d", "/c", "fused", "a b", "c"], env=env, capture_output=True,
                         stdin=subprocess.DEVNULL, text=True, encoding="utf-8", timeout=120)
    assert (out.stdout.strip(), out.returncode) == (want, 3), out.stderr
    # An explicit FUSED_ENV wins over the baked default.
    out = subprocess.run(["cmd", "/d", "/c", "fused"], env={**env, "FUSED_ENV": "prod"},
                         capture_output=True, stdin=subprocess.DEVNULL, text=True,
                         encoding="utf-8", timeout=120)
    assert out.stdout.strip() == "prod []"
    # PowerShell must pick fused.cmd, not the extensionless sh script beside it.
    out = subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command",
                          "fused 'a b'; exit $LASTEXITCODE"], env=env, capture_output=True,
                         stdin=subprocess.DEVNULL, text=True, encoding="utf-8", timeout=120)
    assert (out.stdout.strip(), out.returncode) == (f"{fusedcli.workbench_env()} ['a b']", 3), out.stderr


# ---- share upload runner ----------------------------------------------------

def _run_upload(tmp_path, command):
    from fused_render import share_file

    paths = {k: str(tmp_path / k) for k in ("result", "log", "done")}
    argv = share_file._upload_argv(command[:-1], command[-1], paths)
    assert argv[0] == sys.executable and argv[1].endswith("_share_upload_runner.py")
    proc = subprocess.run(argv, timeout=120)
    assert proc.returncode == 0
    return {k: open(v, encoding="utf-8").read() for k, v in paths.items()}


def test_upload_runner_writes_result_log_and_exit_code(tmp_path):
    code = "import sys; print('out'); print('err', file=sys.stderr); sys.exit(int(sys.argv[1]))"
    got = _run_upload(tmp_path, [sys.executable, "-c", code, "0"])
    assert (got["result"].strip(), got["log"].strip(), got["done"].strip()) == ("out", "err", "0")
    got = _run_upload(tmp_path, [sys.executable, "-c", code, "4"])
    assert got["done"].strip() == "4"
    assert not os.path.exists(tmp_path / "done.tmp")


def test_upload_runner_reports_a_command_that_cannot_start(tmp_path):
    got = _run_upload(tmp_path, [str(tmp_path / "no-such-program"), "x"])
    assert got["done"].strip() == "127" and "no-such-program" in got["log"]


def test_spawn_upload_runs_detached_and_the_state_machine_reads_it(tmp_path, monkeypatch):
    from fused_render import share_app, share_file

    monkeypatch.setattr(share_app, "STATE_DIR", str(tmp_path / "state"))
    shim = tmp_path / "shim.py"
    shim.write_text("import json, sys\n"
                    "req = json.load(open(sys.argv[1], encoding='utf-8'))\n"
                    "print(json.dumps({'remote': 'fd://x/' + req['share_id'], 's3_uri': 's3://b/k'}))\n",
                    encoding="utf-8")
    monkeypatch.setattr(share_app, "_shim_command", lambda: ([sys.executable, str(shim)], None))
    monkeypatch.setattr(share_file, "fused_cli", lambda: fusedcli.FusedCli([sys.executable], False))
    src = tmp_path / "data.bin"
    src.write_bytes(b"x" * 10)
    state = share_file.start_upload(str(src), "job-1")
    deadline = time.monotonic() + 60
    while state["state"] == "running" and time.monotonic() < deadline:
        time.sleep(0.05)
        state = share_file.read_upload_state("job-1")
    assert state["state"] == "done", state
    assert state["remote"] == "fd://x/job-1" and state["bytes"] == 10


def test_cancel_upload_kills_the_runner_and_the_command(tmp_path, monkeypatch):
    from fused_render import share_app, share_file

    monkeypatch.setattr(share_app, "STATE_DIR", str(tmp_path / "state"))
    started = tmp_path / "started"
    shim = tmp_path / "shim.py"
    shim.write_text("import os, sys, time\n"
                    f"open({str(started)!r}, 'w', encoding='utf-8').write(str(os.getpid()))\n"
                    "time.sleep(120)\n", encoding="utf-8")
    monkeypatch.setattr(share_app, "_shim_command", lambda: ([sys.executable, str(shim)], None))
    monkeypatch.setattr(share_file, "fused_cli", lambda: fusedcli.FusedCli([sys.executable], False))
    src = tmp_path / "data.bin"
    src.write_bytes(b"x")
    assert share_file.start_upload(str(src), "job-2")["state"] == "running"
    deadline = time.monotonic() + 60
    while not (started.exists() and started.read_text(encoding="utf-8")) and time.monotonic() < deadline:
        time.sleep(0.05)
    worker = int(started.read_text(encoding="utf-8"))
    state = share_file.cancel_upload("job-2")
    deadline = time.monotonic() + 30
    while (state["state"] == "running" or _platform.pid_alive(worker)) and time.monotonic() < deadline:
        time.sleep(0.05)
        state = share_file.read_upload_state("job-2")
    assert state["state"] == "cancelled"      # no `done` file: killed, not finished
    assert not _platform.pid_alive(worker)    # the command behind the runner went too


# ---- check-ignore reader ----------------------------------------------------

def _oracle(monkeypatch, read_fd):
    from fused_render.server import gitignore as gi

    oracle = gi._IgnoreOracle.__new__(gi._IgnoreOracle)
    oracle.broken = False
    oracle._buf = b""

    class _Proc:
        stdout = os.fdopen(read_fd, "rb", buffering=0)

    oracle.proc = _Proc()
    monkeypatch.setattr(gi._platform, "IS_WINDOWS", True)
    monkeypatch.setattr(gi.select, "select",
                        lambda *a: pytest.fail("select() does not take pipes on Windows"))
    return oracle


def test_check_ignore_reads_through_a_thread_where_select_cannot(monkeypatch):
    r, w = os.pipe()
    oracle = _oracle(monkeypatch, r)
    try:
        oracle._deadline = time.monotonic() + 10
        os.write(w, b"a\0b\0")
        assert oracle._read_field() == b"a"
        assert oracle._read_field() == b"b"
        threading.Timer(0.2, lambda: os.write(w, b"late\0")).start()
        assert oracle._read_field() == b"late"   # waits for bytes that arrive in time
        os.close(w)
        w = None
        assert oracle._read_chunk() == b""        # end of stream ...
        assert oracle._read_chunk() == b""        # ... and it stays the answer
    finally:
        if w is not None:
            os.close(w)
        oracle.proc.stdout.close()


def test_check_ignore_thread_reader_times_out_on_a_stalled_child(monkeypatch):
    r, w = os.pipe()
    oracle = _oracle(monkeypatch, r)
    try:
        oracle.DEADLINE_S = 0.2
        oracle._deadline = time.monotonic() + 0.2
        started = time.monotonic()
        with pytest.raises(TimeoutError):
            oracle._read_chunk()
        assert 0.15 <= time.monotonic() - started < 5
        oracle._deadline = time.monotonic() - 1
        with pytest.raises(TimeoutError):          # an expired deadline never blocks
            oracle._read_chunk()
    finally:
        os.close(w)                                 # unblocks the reader thread
        oracle.proc.stdout.close()


def test_gitignore_filtering_works_end_to_end_on_the_thread_reader(tmp_path, monkeypatch):
    import shutil

    from fused_render.server import gitignore as gi

    if shutil.which("git") is None:
        pytest.skip("git is not installed")
    subprocess.run(["git", "init", "-q", str(tmp_path)], check=True, timeout=60)
    (tmp_path / ".gitignore").write_text("*.log\n!keep.log\n", encoding="utf-8")
    monkeypatch.setattr(gi._platform, "IS_WINDOWS", True)
    monkeypatch.setattr(gi.select, "select", lambda *a: pytest.fail("select on a pipe"))
    oracle = gi._IgnoreOracle(str(tmp_path))
    try:
        assert oracle.ignored(["a.log", "b.txt", "keep.log"]) == {"a.log"}
        assert oracle.ignored(["c.log"]) == {"c.log"}  # the reader thread is reused
        assert not oracle.broken
    finally:
        oracle.close()


# ---- logs -------------------------------------------------------------------

def _handler(tmp_path):
    from fused_render import logs

    handler = logs._RotatingFileHandler(str(tmp_path / "app.log"), maxBytes=200, backupCount=1,
                                        encoding="utf-8")
    handler.setFormatter(logging.Formatter("%(message)s"))
    return handler


def _record(text):
    return logging.LogRecord("t", logging.INFO, __file__, 1, text, None, None)


def test_log_rollover_refused_on_windows_keeps_logging(tmp_path, monkeypatch):
    from fused_render import logs

    handler = _handler(tmp_path)
    monkeypatch.setattr(logs._platform, "IS_WINDOWS", True)

    def refuse(src, dst):
        raise PermissionError(13, "The process cannot access the file")

    monkeypatch.setattr(handler, "rotate", refuse)
    errors = []
    monkeypatch.setattr(handler, "handleError", lambda record: errors.append(record))
    try:
        for i in range(20):
            handler.emit(_record(f"line {i} " + "x" * 40))
    finally:
        handler.close()
    text = (tmp_path / "app.log").read_text(encoding="utf-8")
    assert errors == []
    assert all(f"line {i} " in text for i in range(20))  # no record was dropped


def test_log_rollover_refusal_still_raises_off_windows(tmp_path, monkeypatch):
    from fused_render import logs

    handler = _handler(tmp_path)
    monkeypatch.setattr(logs._platform, "IS_WINDOWS", False)

    def refuse(src, dst):
        raise PermissionError(13, "denied")

    monkeypatch.setattr(handler, "rotate", refuse)
    try:
        with pytest.raises(PermissionError):
            handler.doRollover()
    finally:
        handler.close()


def test_log_rollover_still_rotates(tmp_path):
    handler = _handler(tmp_path)
    try:
        for i in range(20):
            handler.emit(_record(f"line {i} " + "x" * 40))
    finally:
        handler.close()
    assert (tmp_path / "app.log.1").exists()


@windows_only
def test_real_log_rollover_with_a_reader_holding_the_file(tmp_path):
    handler = _handler(tmp_path)
    try:
        handler.emit(_record("first " + "x" * 300))
        with open(tmp_path / "app.log", encoding="utf-8"):  # an editor, the diag bundle
            handler.emit(_record("second " + "x" * 300))   # rollover refused: appended
        text = (tmp_path / "app.log").read_text(encoding="utf-8")
        assert "first" in text and "second" in text
        handler.emit(_record("third"))                      # reader gone: rolls over now
        assert (tmp_path / "app.log.1").exists()
    finally:
        handler.close()


# ---- canvas writer lock (one code path on every OS now) ---------------------

def test_canvas_writer_lock_claim_release_and_card(tmp_path):
    from fused_render import canvas_sync_state as css

    path = str(tmp_path / ".sync" / "c.lock")
    outcome, me = css.claim_lock(path)
    try:
        assert outcome == "taken" and me["pid"] == os.getpid()
        # The owner's card is readable by anyone while the lock is held.
        assert css.read_lock(path)["pid"] == os.getpid()
        assert css.lock_holder(path) is None          # ours
        assert css.claim_lock(path)[0] == "ours"      # handed over in-process
    finally:
        assert css.release_lock(path, None) is True
    assert css.lock_holder(path) is None
    assert css.claim_lock(path)[0] == "taken"          # a clean release is not a takeover
    css.release_all()


def test_canvas_writer_lock_refuses_while_another_process_holds_it(tmp_path):
    from fused_render import canvas_sync_state as css

    path = str(tmp_path / ".sync" / "c.lock")
    code = ("import sys, time\n"
            "from fused_render import canvas_sync_state as css\n"
            "print(css.claim_lock(sys.argv[1])[0], flush=True)\n"
            "sys.stdin.readline()\n")
    holder = subprocess.Popen([sys.executable, "-c", code, path], cwd=REPO, stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, text=True, encoding="utf-8")
    try:
        assert holder.stdout.readline().strip() == "taken"
        outcome, record = css.claim_lock(path)
        assert outcome == "refused" and record["pid"] == holder.pid
        assert css.lock_holder(path)["pid"] == holder.pid
    finally:
        holder.kill()
        holder.wait(30)
        holder.stdin.close()
        holder.stdout.close()
    # The holder died without releasing: the kernel dropped its lock, so the
    # stale file refuses nobody.
    assert css.lock_holder(path) is None
    outcome, prior = css.claim_lock(path)
    try:
        assert outcome == "taken_over" and prior["pid"] == holder.pid
    finally:
        css.release_lock(path, None)


def test_canvas_writer_lock_release_where_an_open_file_cannot_be_unlinked(tmp_path, monkeypatch):
    """Windows: `os.remove` of the still-open lock file is refused. The record
    is emptied instead, so the next claim is "taken", not a takeover of
    ourselves."""
    from fused_render import canvas_sync_state as css

    path = str(tmp_path / ".sync" / "c.lock")
    assert css.claim_lock(path)[0] == "taken"
    real_remove = os.remove

    def refuse(p):
        if p == path:
            raise PermissionError(13, "in use")
        real_remove(p)

    monkeypatch.setattr(css.os, "remove", refuse)
    assert css.release_lock(path, None) is True
    monkeypatch.undo()
    assert os.path.exists(path) and css.read_lock(path) is None
    assert css.claim_lock(path)[0] == "taken"
    css.release_lock(path, None)


@pytest.mark.parametrize("is_windows, left_behind", [(True, False), (False, True)])
def test_canvas_writer_lock_file_is_removed_once_its_fd_is_closed(
        tmp_path, monkeypatch, is_windows, left_behind):
    """Windows refuses to unlink the lock file only while it is open: after
    the fd is closed the emptied file is removed, so a release leaves nothing
    in `.sync/`. Off Windows there is no second attempt (a path that could
    not be unlinked there may by then be another process's claim)."""
    from fused_render import canvas_sync_state as css

    path = str(tmp_path / ".sync" / "c.lock")
    assert css.claim_lock(path)[0] == "taken"
    fd = css._HELD[path][0]
    real_remove = os.remove

    def refuse_while_open(p):
        try:
            os.fstat(fd)
        except OSError:
            return real_remove(p)          # closed: nothing holds it now
        raise PermissionError(13, "in use")

    monkeypatch.setattr(css._platform, "IS_WINDOWS", is_windows)
    monkeypatch.setattr(css.os, "remove", refuse_while_open)
    assert css.release_lock(path, None) is True
    monkeypatch.undo()
    assert os.path.exists(path) is left_behind
    assert css.claim_lock(path)[0] == "taken"
    css.release_lock(path, None)


def test_canvas_pid_probe_never_sends_a_signal(monkeypatch):
    from fused_render import canvas_mirror, canvas_sync_state as css

    probed = []
    monkeypatch.setattr(os, "kill", lambda *a: pytest.fail("os.kill(pid, 0) is CTRL_C_EVENT on Windows"))
    monkeypatch.setattr(_platform, "probe_pid", lambda pid: probed.append(pid))
    assert css.pid_alive(4321) is True
    assert canvas_mirror._pid_alive(4321) in (True, False)
    assert probed == [4321, 4321]

    def gone(pid):
        raise ProcessLookupError(pid)

    monkeypatch.setattr(_platform, "probe_pid", gone)
    assert css.pid_alive(4321) is False and canvas_mirror._pid_alive(4321) is False


def test_canvas_mirror_stops_the_child_through_the_seam(monkeypatch):
    from fused_render import canvas_mirror

    assert canvas_mirror._spawn_kwargs() == _platform.detach_kwargs()
    sent = []
    monkeypatch.setattr(_platform, "kill_group", lambda pid, sig: sent.append((pid, sig)) or True)

    class _Proc:
        pid = 77

    canvas_mirror._signal(_Proc(), None)
    assert sent == [(77, None)]


# ---- one-line degrades ------------------------------------------------------

def test_engine_builds_no_bash_wrapper_on_windows(monkeypatch, tmp_path):
    from fused_render import engine

    monkeypatch.setenv("PYTHONHOME", str(tmp_path))
    monkeypatch.setattr(engine._platform, "IS_WINDOWS", True)
    path, why = engine._wrapper_interpreter(sys.executable)
    assert path is None and "macOS" in why


def test_uv_bin_finds_uv_exe_beside_the_interpreter(monkeypatch, tmp_path):
    from fused_render import envinstall

    scripts = tmp_path / "Scripts"
    scripts.mkdir()
    (scripts / "uv.exe").write_bytes(b"")
    monkeypatch.delenv("FUSED_RENDER_UV_BIN", raising=False)
    monkeypatch.setattr(envinstall.sys, "executable", str(tmp_path / "python.exe"))
    assert envinstall.uv_bin() == str(scripts / "uv.exe")
    (tmp_path / "uv.exe").write_bytes(b"")
    assert envinstall.uv_bin() == str(tmp_path / "uv.exe")


def test_detached_workers_use_the_self_detach_seam(monkeypatch):
    from fused_render.index import runner

    assert runner._detach_kwargs() == _platform.self_detach_kwargs()
    monkeypatch.setattr(_platform._mod, "IS_WINDOWS", True)
    flags = runner._detach_kwargs()["creationflags"]
    assert flags & _platform._mod.CREATE_NEW_PROCESS_GROUP and flags & _platform._mod.CREATE_NO_WINDOW


@pytest.mark.parametrize("template", ["tar", "zip"])
def test_archive_preview_copies_use_the_readonly_seam(template):
    import importlib.util

    path = os.path.join(REPO, "fused_render", "templates", template, "reader.py")
    spec = importlib.util.spec_from_file_location(f"{template}_reader_under_test", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    # The shared helper, not a private chmod: on Windows it must do nothing
    # (a read-only file there can be neither replaced nor cleaned up).
    assert mod._make_readonly.__name__ == "make_readonly"
    assert mod._make_readonly.__module__ == "platutil"


def test_env_install_worker_loads_the_seam_without_the_package():
    code = ("import sys, importlib.util\n"
            "spec = importlib.util.spec_from_file_location('w', sys.argv[1])\n"
            "w = importlib.util.module_from_spec(spec); spec.loader.exec_module(w)\n"
            "assert callable(w._platutil.replace)\n"
            "assert not [m for m in sys.modules if m == 'fused_render' or m.startswith('fused_render.')]\n"
            "print('ok')\n")
    worker = os.path.join(REPO, "fused_render", "_env_install_worker.py")
    out = subprocess.run([sys.executable, "-I", "-c", code, worker], capture_output=True,
                         text=True, encoding="utf-8", timeout=120, cwd=os.path.dirname(REPO))
    assert out.stdout.strip() == "ok", out.stderr
