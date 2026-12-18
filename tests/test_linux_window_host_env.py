"""The Linux window host uses WebKitGTK's DMABUF (GPU) renderer unless the
user turned it off in the environment, and paints page content on the CPU
unless the user chose otherwise."""
import pytest

from fused_render.supervisor._linux import window_host

VAR = "WEBKIT_DISABLE_DMABUF_RENDERER"


@pytest.mark.parametrize(("value", "active"), [(None, True), ("0", True), ("1", False)])
def test_gpu_rendering_active_follows_webkit_env(monkeypatch, value, active):
    if value is None:
        monkeypatch.delenv(VAR, raising=False)
    else:
        monkeypatch.setenv(VAR, value)
    assert window_host.gpu_rendering_active() is active


def test_load_toolkit_leaves_the_renderer_alone(monkeypatch):
    monkeypatch.delenv(VAR, raising=False)
    monkeypatch.setitem(window_host.sys.modules, "gi", None)
    with pytest.raises(window_host.ToolkitUnavailable):
        window_host.load_toolkit()
    assert VAR not in window_host.os.environ


CPU_VAR = window_host.CPU_PAINTING_VAR


def _unset_cpu_var(monkeypatch):
    # setenv first so monkeypatch restores the original state after a call
    # writes the variable straight into os.environ.
    monkeypatch.setenv(CPU_VAR, "")
    monkeypatch.delenv(CPU_VAR)


def test_cpu_painting_defaults_on(monkeypatch):
    _unset_cpu_var(monkeypatch)
    window_host.default_cpu_painting()
    assert window_host.os.environ[CPU_VAR] == "1"


@pytest.mark.parametrize("value", ["0", "1"])
def test_cpu_painting_keeps_the_users_value(monkeypatch, value):
    monkeypatch.setenv(CPU_VAR, value)
    window_host.default_cpu_painting()
    assert window_host.os.environ[CPU_VAR] == value


def test_main_sets_cpu_painting_before_loading_the_toolkit(monkeypatch):
    _unset_cpu_var(monkeypatch)
    seen = {}

    def fake_load_toolkit():
        seen["value"] = window_host.os.environ.get(CPU_VAR)
        raise window_host.ToolkitUnavailable("no display")

    monkeypatch.setattr(window_host, "load_toolkit", fake_load_toolkit)
    code = window_host.main(["--port", "1", "--socket", "s", "--state", "t"])
    assert code == window_host.EXIT_UNAVAILABLE
    assert seen["value"] == "1"
