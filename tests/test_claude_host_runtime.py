"""Session hosts started from a vanishing path (an AppImage mount) run from a
per-user copy of the interpreter and of the host code."""
import importlib.util
import os
import shutil
import subprocess
import sys
import threading
import time

import pytest

AGENT_PATH = os.path.join("fused_render", "claude_agent", "agent.py")
BACKENDS = ("claude", "copilot", "codex", "gemini", "opencode", "cursor")


@pytest.fixture
def agent(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    spec = importlib.util.spec_from_file_location("claude_agent_host_runtime", AGENT_PATH)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture
def vanishing(agent, monkeypatch):
    monkeypatch.setattr(agent, "_vanishing_path", lambda path: True)
    # The background build is driven by hand: `_build_host_runtime()` runs it
    # on the test's thread, `_host_runtime()` only starts one.
    monkeypatch.setattr(agent, "_kick_host_runtime_build", lambda: None)


@pytest.fixture
def fake_python(agent, tmp_path, monkeypatch):
    """A self-contained interpreter layout, `<prefix>/bin/python`,
    `<prefix>/lib/python3.99`, whatever the interpreter running the tests is."""
    prefix = tmp_path / "fakepy"
    (prefix / "bin").mkdir(parents=True)
    (prefix / "bin" / "python3.99").write_bytes(b"#!/bin/sh\nexit 0\n")
    os.chmod(prefix / "bin" / "python3.99", 0o755)
    stdlib = prefix / "lib" / "python3.99"
    (stdlib / "site-packages").mkdir(parents=True)
    (stdlib / "os.py").write_text("x = 1\n")
    (stdlib / "site-packages" / "junk.py").write_text("y = 1\n")
    (prefix / "lib" / "libpython3.99.so.1.0").write_bytes(b"lib")
    (prefix / "lib" / "libsystem.so.6").write_bytes(b"other")
    monkeypatch.setattr(agent.sys, "executable", str(prefix / "bin" / "python3.99"))
    monkeypatch.setattr(agent.sysconfig, "get_path", lambda name: str(stdlib))
    monkeypatch.setattr(agent, "_probe_interpreter", lambda exe: True)
    return prefix


def _tree(root):
    return sorted(os.path.relpath(os.path.join(d, f), root)
                  for d, _, fs in os.walk(root) for f in fs)


def test_host_code_copy_keeps_the_package_layout(agent):
    root = agent._stable_host_code()
    home = os.environ["FUSED_RENDER_HOME"]
    assert root.startswith(os.path.join(home, "host-runtime") + os.sep)
    pkg = os.path.dirname(agent.HERE)
    for backend, host in agent._HOST_FILES.items():
        rel = os.path.relpath(host, pkg)
        assert os.path.isfile(os.path.join(root, rel)), backend
    for rel in ("claude_agent/agent.py", "templates/shared/appenv.py", "_wsl.py",
                "permission_risk.py", "permission_policy.py", "agent_backends/opencode_config.py"):
        assert os.path.isfile(os.path.join(root, rel)), rel
    assert os.access(os.path.join(root, "claude_shell_prefix.sh"), os.X_OK)
    assert not [p for p in _tree(root) if "__pycache__" in p or p.endswith(".js")]


def test_host_code_copy_is_named_by_content_and_never_rewritten(agent, monkeypatch):
    root = agent._stable_host_code()
    marker = os.path.join(root, "marker")
    open(marker, "w").write("live host")
    assert agent._stable_host_code() == root
    assert open(marker).read() == "live host"
    # Different content, different directory; the old one stays.
    real = agent._host_code_files
    def changed():
        files = real()
        extra = os.path.join(os.path.dirname(root), "extra.py")
        open(extra, "w").write("x = 1\n")
        return files + [("claude_agent/zz_extra.py", extra)]
    monkeypatch.setattr(agent, "_host_code_files", changed)
    other = agent._stable_host_code()
    assert other and other != root and os.path.isdir(root)


def test_host_code_copy_leaves_no_scratch_dirs(agent):
    agent._stable_host_code()
    base = os.path.join(os.environ["FUSED_RENDER_HOME"], "host-runtime")
    assert [n for n in os.listdir(base) if n.startswith(".tmp")] == []


def test_host_code_copy_failing_to_publish_gives_nothing(agent, monkeypatch):
    def boom(src, dst):
        raise OSError("no space")
    monkeypatch.setattr(agent.os, "rename", boom)
    assert agent._stable_host_code() == ""
    base = os.path.join(os.environ["FUSED_RENDER_HOME"], "host-runtime")
    assert [n for n in os.listdir(base) if n.startswith(".tmp")] == []


def test_the_copied_agent_loads_by_path_without_fused_render(agent, tmp_path):
    """What session_host does with `req["agent"]`, in the copied interpreter."""
    root = agent._stable_host_code()
    interp = agent._stable_interpreter()
    if not interp:
        pytest.skip("the test interpreter's layout cannot be copied")
    script = (
        "import importlib.util, sys\n"
        "spec = importlib.util.spec_from_file_location('claude_agent_host', sys.argv[1])\n"
        "mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)\n"
        "assert 'fused_render' not in sys.modules\n"
        "assert mod._SHARED.startswith(sys.argv[2]), mod._SHARED\n"
        "assert mod.HERE.startswith(sys.argv[2])\n"
        "assert mod._opencode_config() and mod._risk_module() and mod._WSL is not None\n"
        "print(sys.prefix)\n")
    out = subprocess.run(
        [interp, "-I", "-c", script, os.path.join(root, "claude_agent", "agent.py"), root],
        capture_output=True, text=True, cwd=str(tmp_path), timeout=60,
        env={"PATH": os.defpath, "FUSED_RENDER_HOME": os.environ["FUSED_RENDER_HOME"]})
    assert out.returncode == 0, out.stderr
    assert out.stdout.strip() == os.path.dirname(os.path.dirname(interp))


def test_interpreter_copy_is_reused_has_no_site_packages_and_only_libpython(
        agent, fake_python):
    interp = agent._stable_interpreter()
    assert interp and agent._stable_interpreter() == interp
    lib = os.path.join(os.path.dirname(os.path.dirname(interp)), "lib")
    assert not [p for p in _tree(lib) if "site-packages" in p]
    assert sorted(n for n in os.listdir(lib) if ".so" in n) == ["libpython3.99.so.1.0"]
    base = os.path.join(os.environ["FUSED_RENDER_HOME"], "host-runtime")
    assert [n for n in os.listdir(base) if n.startswith(".tmp")] == []


def test_interpreter_with_a_stdlib_outside_its_prefix_is_not_copied(
        agent, fake_python, tmp_path, monkeypatch):
    shared = tmp_path / "usr-lib" / "python3.99"
    shared.mkdir(parents=True)
    monkeypatch.setattr(agent.sysconfig, "get_path", lambda name: str(shared))
    assert agent._stable_interpreter() == ""
    assert not os.path.exists(os.path.join(os.environ["FUSED_RENDER_HOME"], "host-runtime"))


def test_interpreter_copy_that_does_not_run_is_dropped(agent, fake_python, monkeypatch):
    monkeypatch.setattr(agent, "_probe_interpreter", lambda exe: False)
    assert agent._stable_interpreter() == ""
    base = os.path.join(os.environ["FUSED_RENDER_HOME"], "host-runtime")
    assert os.listdir(base) == []


def test_probe_runs_the_copy_and_reads_its_exit_status(agent, monkeypatch):
    seen = []
    def fake_run(argv, **kw):
        seen.append(argv)
        return subprocess.CompletedProcess(argv, 3)
    monkeypatch.setattr(agent.subprocess, "run", fake_run)
    assert agent._probe_interpreter("/x/python") is False
    assert seen[0][:2] == ["/x/python", "-I"]
    for mod in ("ssl", "hashlib", "ctypes", "fcntl", "socket"):
        assert mod in seen[0][-1]


def test_a_failing_existing_copy_is_left_in_place_and_a_new_one_built_beside_it(
        agent, fake_python, monkeypatch):
    interp = agent._stable_interpreter()
    dst = os.path.dirname(os.path.dirname(interp))
    open(os.path.join(dst, "marker"), "w").write("live host")
    agent._PROBED_INTERPRETERS.clear()
    results = iter([False, True])
    monkeypatch.setattr(agent, "_probe_interpreter", lambda exe: next(results))
    fresh = agent._stable_interpreter()
    fresh_dir = os.path.dirname(os.path.dirname(fresh))
    base = os.path.dirname(dst)
    assert fresh != interp
    assert os.path.dirname(fresh_dir) == base
    assert os.path.basename(fresh_dir).startswith(os.path.basename(dst) + "-")
    assert open(os.path.join(dst, "marker")).read() == "live host"
    assert os.access(interp, os.X_OK)
    assert [n for n in os.listdir(base) if n.startswith(".")] == []


def test_a_sibling_copy_that_probes_ok_is_found_without_another_build(
        agent, fake_python, monkeypatch):
    interp = agent._stable_interpreter()
    dst = os.path.dirname(os.path.dirname(interp))
    agent._PROBED_INTERPRETERS.clear()
    results = iter([False, True])
    monkeypatch.setattr(agent, "_probe_interpreter", lambda exe: next(results))
    fresh = agent._stable_interpreter()
    agent._PROBED_INTERPRETERS.clear()
    monkeypatch.setattr(agent, "_probe_interpreter", lambda exe: exe == fresh)
    assert agent._stable_interpreter() == fresh
    assert sorted(n for n in os.listdir(os.path.dirname(dst))) == sorted(
        [os.path.basename(dst), os.path.basename(os.path.dirname(os.path.dirname(fresh)))])


def test_an_existing_copy_is_probed_once_per_process(agent, fake_python, monkeypatch):
    agent._stable_interpreter()
    agent._PROBED_INTERPRETERS.clear()
    calls = []
    monkeypatch.setattr(agent, "_probe_interpreter", lambda exe: calls.append(exe) or True)
    agent._stable_interpreter()
    agent._stable_interpreter()
    assert len(calls) == 1


def test_old_scratch_dirs_are_swept_and_recent_ones_kept(agent):
    base = os.path.join(os.environ["FUSED_RENDER_HOME"], "host-runtime")
    os.makedirs(base)
    old_tmp, fresh, code = (os.path.join(base, n) for n in
                            (".tmp-a", ".tmp-c", "code-d"))
    for d in (old_tmp, fresh, code):
        os.makedirs(d)
    ancient = os.path.getmtime(base) - 2 * agent._HOST_RUNTIME_SCRATCH_TTL_SECONDS
    for d in (old_tmp, code):
        os.utime(d, (ancient, ancient))
    agent._sweep_host_runtime_scratch()
    assert sorted(os.listdir(base)) == [".tmp-c", "code-d"]


@pytest.fixture
def stub_runtime(agent, tmp_path, monkeypatch):
    interp = tmp_path / "stub-python"
    interp.write_text("")
    os.chmod(interp, 0o755)
    monkeypatch.setattr(agent, "_stable_interpreter", lambda: str(interp))
    return str(interp)


@pytest.mark.parametrize("backend", BACKENDS)
def test_vanishing_app_starts_every_host_from_the_stable_runtime(
        agent, vanishing, stub_runtime, backend):
    agent._build_host_runtime()
    argv, agent_path = agent._host_launch(backend)
    interp, code = agent._host_runtime()
    assert interp == stub_runtime
    pkg = os.path.dirname(agent.HERE)
    rel = os.path.relpath(agent._HOST_FILES[backend], pkg)
    assert argv == [interp, "-I", os.path.join(code, rel)]
    assert agent_path == os.path.join(code, "claude_agent", "agent.py")
    assert os.path.isfile(argv[2]) and os.path.isfile(agent_path)


@pytest.mark.parametrize("backend", BACKENDS)
def test_not_vanishing_starts_hosts_where_they_are(agent, monkeypatch, backend):
    monkeypatch.setattr(agent, "_vanishing_path", lambda path: False)
    argv, agent_path = agent._host_launch(backend)
    assert argv == [sys.executable, agent._HOST_FILES[backend]]
    assert agent_path == os.path.abspath(agent.__file__)
    assert not os.path.exists(os.path.join(os.environ["FUSED_RENDER_HOME"], "host-runtime"))


def test_appdir_marks_the_app_vanishing(agent, stub_runtime, monkeypatch):
    monkeypatch.setenv("APPDIR", os.path.dirname(os.path.realpath(sys.executable)))
    monkeypatch.setattr(agent, "_kick_host_runtime_build", lambda: None)
    agent._build_host_runtime()
    assert agent._host_runtime() is not None


def test_the_first_launch_never_builds_on_the_callers_thread(
        agent, monkeypatch, stub_runtime):
    monkeypatch.setattr(agent, "_vanishing_path", lambda path: True)
    started = threading.Event()
    release = threading.Event()
    real = agent._stable_host_code
    def slow():
        started.set()
        assert release.wait(30)
        return real()
    monkeypatch.setattr(agent, "_stable_host_code", slow)
    try:
        argv, agent_path = agent._host_launch("claude")
        # Not built yet: the mounted launch, returned without waiting for the build.
        assert argv == [sys.executable, agent._HOST_FILES["claude"]]
        assert agent_path == os.path.abspath(agent.__file__)
        assert started.wait(30)
        # A second caller during the build neither blocks nor starts another.
        assert agent._host_runtime() is None
    finally:
        release.set()
    deadline = time.monotonic() + 30
    while agent._host_runtime() is None and time.monotonic() < deadline:
        time.sleep(0.01)
    assert agent._host_runtime() is not None


def test_a_failed_copy_falls_back_to_the_mounted_host_then_retries(
        agent, vanishing, stub_runtime, monkeypatch):
    real_code = agent._stable_host_code
    monkeypatch.setattr(agent, "_stable_host_code", lambda: "")
    clock = [1000.0]
    monkeypatch.setattr(agent, "_host_runtime_clock", lambda: clock[0])
    agent._build_host_runtime()
    argv, agent_path = agent._host_launch("claude")
    assert argv == [sys.executable, agent._HOST_FILES["claude"]]
    assert agent_path == os.path.abspath(agent.__file__)
    kicks = []
    monkeypatch.setattr(agent, "_kick_host_runtime_build", lambda: kicks.append(1))
    # Inside the retry window no new build is started.
    assert agent._host_runtime() is None and kicks == []
    clock[0] += agent._HOST_RUNTIME_RETRY_SECONDS + 1
    assert agent._host_runtime() is None and kicks == [1]
    monkeypatch.setattr(agent, "_stable_host_code", real_code)
    agent._build_host_runtime()
    assert agent._host_runtime() is not None


def test_a_failed_interpreter_copy_falls_back_too(agent, vanishing, monkeypatch):
    monkeypatch.setattr(agent, "_stable_interpreter", lambda: "")
    agent._build_host_runtime()
    argv, agent_path = agent._host_launch("codex")
    assert argv == [sys.executable, agent._HOST_FILES["codex"]]
    assert agent_path == os.path.abspath(agent.__file__)


def test_runtime_is_made_once_per_process(agent, vanishing, stub_runtime, monkeypatch):
    calls = []
    real = agent._stable_host_code
    monkeypatch.setattr(agent, "_stable_host_code", lambda: calls.append(1) or real())
    agent._build_host_runtime()
    first = agent._host_runtime()
    assert agent._host_runtime() == first and len(calls) == 1


def test_a_deleted_runtime_is_dropped_and_the_launch_uses_the_mounted_host(
        agent, vanishing, stub_runtime, monkeypatch):
    agent._build_host_runtime()
    interp, code = agent._host_runtime()
    shutil.rmtree(code)
    kicks = []
    monkeypatch.setattr(agent, "_kick_host_runtime_build", lambda: kicks.append(1))
    argv, agent_path = agent._host_launch("claude")
    assert argv == [sys.executable, agent._HOST_FILES["claude"]]
    assert kicks == [1]
    assert agent._HOST_RUNTIME_MEMO["value"] is None


def test_a_missing_host_file_drops_the_runtime(agent, vanishing, stub_runtime):
    agent._build_host_runtime()
    interp, code = agent._host_runtime()
    rel = os.path.relpath(agent._HOST_FILES["gemini"], os.path.dirname(agent.HERE))
    os.remove(os.path.join(code, rel))
    argv, _ = agent._host_launch("gemini")
    assert argv == [sys.executable, agent._HOST_FILES["gemini"]]
    assert agent._HOST_RUNTIME_MEMO["value"] is None


def test_popen_retries_once_from_the_package_when_the_stable_argv_fails(
        agent, monkeypatch):
    calls = []
    def popen(argv, **kw):
        calls.append(argv)
        if argv[0] != sys.executable:
            raise FileNotFoundError(argv[0])
        return "proc"
    monkeypatch.setattr(agent.subprocess, "Popen", popen)
    proc, path = agent._popen_host("claude", ["/gone/python", "-I", "/gone/host.py"],
                                   "/gone/agent.py", stdin=None)
    assert proc == "proc"
    assert calls[-1] == [sys.executable, agent._HOST_FILES["claude"]]
    assert path == os.path.abspath(agent.__file__)


def test_popen_of_the_mounted_argv_does_not_retry(agent, monkeypatch):
    def popen(argv, **kw):
        raise FileNotFoundError(argv[0])
    monkeypatch.setattr(agent.subprocess, "Popen", popen)
    with pytest.raises(FileNotFoundError):
        agent._popen_host("claude", [sys.executable, "x"], "a")


def _file_prompt(agent, tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_ORIGIN", "http://127.0.0.1:9")
    monkeypatch.setattr(agent, "_custom_env", lambda origin, file: False)
    page = tmp_path / "data.py"
    page.write_text("x = 1\n")
    return agent._system_prompt(str(page))


def test_file_prompt_names_the_app_interpreter_the_server_passed(
        agent, tmp_path, monkeypatch):
    monkeypatch.setattr(agent, "_APP_PYTHON", "/app/bin/python-app")
    prompt = _file_prompt(agent, tmp_path, monkeypatch)
    assert "`/app/bin/python-app`" in prompt
    assert sys.executable not in prompt


def test_file_prompt_falls_back_to_this_interpreter(agent, tmp_path, monkeypatch):
    monkeypatch.setattr(agent, "_APP_PYTHON", "")
    assert "`%s`" % sys.executable in _file_prompt(agent, tmp_path, monkeypatch)


@pytest.mark.parametrize("host", ["session_host", "codex_host", "copilot_host",
                                  "gemini_host", "opencode_host", "cursor_host"])
def test_every_host_adopts_the_servers_interpreter(host):
    src = open(os.path.join(os.path.dirname(AGENT_PATH), host + ".py")).read()
    assert 'agent._APP_PYTHON = req.get("app_python", "")' in src


def test_the_copied_permission_server_finds_the_policy_and_everything_it_loads(
        agent, tmp_path, monkeypatch):
    """The server the CLI runs is the stable copy, not the packaged file: its
    policy, the risk read and the shared AI client (with its sibling) all
    resolve from beside it, and `decide` gets a real answer through them."""
    monkeypatch.delenv("FUSED_RENDER_PERMISSION_RISK", raising=False)
    path = agent._permission_server_path()
    assert path.startswith(os.path.join(os.environ["FUSED_RENDER_HOME"], "host-runtime") + os.sep)
    spec = importlib.util.spec_from_file_location("copied_permission_server", path)
    srv = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(srv)

    root = os.path.dirname(os.path.dirname(path))
    policy = srv._policy()
    assert policy.__file__.startswith(root + os.sep)
    risk = policy._risk()
    assert risk.__file__.startswith(root + os.sep)
    assert risk._fused_ai().__file__.startswith(root + os.sep)

    prompts = []
    monkeypatch.setattr(risk, "_default_call", lambda prompt, system, timeout:
                        prompts.append(prompt) or '{"severity": "low"}')
    project = tmp_path / "proj"
    project.mkdir()
    (project / "run.py").write_text("print('SCRIPT_BODY')\n")
    verdict = policy.decide("Bash", {"command": "python run.py"}, cwd=str(project))
    assert verdict["action"] == "allow" and verdict["why"] == "model" and verdict["severity"] == "low"
    assert "SCRIPT_BODY" in prompts[0]
