"""Session hosts started from a vanishing path (an AppImage mount) run from a
per-user copy of the interpreter and of the host code."""
import importlib.util
import os
import subprocess
import sys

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
                "permission_risk.py", "agent_backends/opencode_config.py"):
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
    assert interp and os.path.isfile(interp)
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


def test_interpreter_copy_is_reused_and_has_no_site_packages(agent):
    interp = agent._stable_interpreter()
    assert interp and agent._stable_interpreter() == interp
    lib = os.path.join(os.path.dirname(os.path.dirname(interp)), "lib")
    assert not [p for p in _tree(lib) if "site-packages" in p]
    base = os.path.join(os.environ["FUSED_RENDER_HOME"], "host-runtime")
    assert [n for n in os.listdir(base) if n.startswith(".tmp")] == []


def test_interpreter_copy_that_does_not_run_is_dropped(agent, monkeypatch):
    real_run = subprocess.run
    def fail(*a, **k):
        r = real_run([sys.executable, "-c", "raise SystemExit(3)"], capture_output=True)
        return r
    monkeypatch.setattr(agent.subprocess, "run", fail)
    assert agent._stable_interpreter() == ""
    base = os.path.join(os.environ["FUSED_RENDER_HOME"], "host-runtime")
    assert os.listdir(base) == []


@pytest.mark.parametrize("backend", BACKENDS)
def test_vanishing_app_starts_every_host_from_the_stable_runtime(
        agent, vanishing, backend):
    argv, agent_path = agent._host_launch(backend)
    interp, code = agent._host_runtime()
    pkg = os.path.dirname(agent.HERE)
    rel = os.path.relpath(agent._HOST_FILES[backend], pkg)
    assert argv == [interp, "-I", os.path.join(code, rel)]
    assert agent_path == os.path.join(code, "claude_agent", "agent.py")
    assert os.path.isfile(argv[2]) and os.path.isfile(agent_path)
    assert not interp.startswith(sys.prefix + os.sep) or sys.prefix == sys.base_prefix


@pytest.mark.parametrize("backend", BACKENDS)
def test_not_vanishing_starts_hosts_where_they_are(agent, monkeypatch, backend):
    monkeypatch.setattr(agent, "_vanishing_path", lambda path: False)
    argv, agent_path = agent._host_launch(backend)
    assert argv == [sys.executable, agent._HOST_FILES[backend]]
    assert agent_path == os.path.abspath(agent.__file__)
    assert not os.path.exists(os.path.join(os.environ["FUSED_RENDER_HOME"], "host-runtime"))


def test_appdir_marks_the_app_vanishing(agent, tmp_path, monkeypatch):
    monkeypatch.setenv("APPDIR", os.path.dirname(os.path.realpath(sys.executable)))
    assert agent._host_runtime() is not None


def test_a_failed_copy_falls_back_to_the_mounted_host_then_retries(
        agent, vanishing, monkeypatch):
    real_code = agent._stable_host_code
    monkeypatch.setattr(agent, "_stable_host_code", lambda: "")
    clock = [1000.0]
    monkeypatch.setattr(agent.time, "monotonic", lambda: clock[0])
    argv, agent_path = agent._host_launch("claude")
    assert argv == [sys.executable, agent._HOST_FILES["claude"]]
    assert agent_path == os.path.abspath(agent.__file__)
    # Inside the retry window the copy is not attempted again.
    monkeypatch.setattr(agent, "_stable_host_code", lambda: pytest.fail("retried"))
    assert agent._host_runtime() is None
    clock[0] += agent._HOST_RUNTIME_RETRY_SECONDS + 1
    monkeypatch.setattr(agent, "_stable_host_code", real_code)
    assert agent._host_runtime() is not None


def test_a_failed_interpreter_copy_falls_back_too(agent, vanishing, monkeypatch):
    monkeypatch.setattr(agent, "_stable_interpreter", lambda: "")
    argv, agent_path = agent._host_launch("codex")
    assert argv == [sys.executable, agent._HOST_FILES["codex"]]
    assert agent_path == os.path.abspath(agent.__file__)


def test_runtime_is_made_once_per_process(agent, vanishing, monkeypatch):
    calls = []
    real = agent._stable_host_code
    monkeypatch.setattr(agent, "_stable_host_code", lambda: calls.append(1) or real())
    first = agent._host_runtime()
    assert agent._host_runtime() == first and len(calls) == 1
