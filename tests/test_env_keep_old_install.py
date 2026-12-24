"""A failed update of an AI engine's environment keeps the old install (D1824).

`mlx` 0.33.0 had no macOS 14 wheel, so the sync after an app update failed there.
uv had not touched the installed packages, but the app refused them because they
no longer matched the manifest, and voice input stopped on an engine that worked.
"""
import hashlib
import json
import shutil
import subprocess
import sys
import types
import zipfile
from pathlib import Path

import pytest

from fused_render import _env_install_worker as worker
from fused_render import envinstall, jobs, projectenv
from fused_render.ai import supervisor

requires_uv = pytest.mark.skipif(shutil.which("uv") is None, reason="needs uv")


@pytest.fixture(autouse=True)
def _isolated(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    # What the fused backend would answer; these tests are not about it.
    monkeypatch.setattr(envinstall, "_script_python", (None, True))
    monkeypatch.setattr(envinstall, "_python_executable", lambda: sys.executable)
    envinstall.reset_venv_validation_cache()
    jobs.reset()
    yield
    jobs.reset()


def _wheel(house: Path, name: str, version: str) -> None:
    house.mkdir(exist_ok=True)
    info = f"{name}-{version}.dist-info"
    files = {f"{name}.py": f"V = '{version}'\n",
             f"{info}/METADATA": f"Metadata-Version: 2.1\nName: {name}\nVersion: {version}\n",
             f"{info}/WHEEL": "Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n"}
    record = "".join(f"{p},sha256={_b64(t)},{len(t)}\n" for p, t in files.items())
    with zipfile.ZipFile(house / f"{name}-{version}-py3-none-any.whl", "w") as z:
        for path, text in files.items():
            z.writestr(path, text)
        z.writestr(f"{info}/RECORD", record + f"{info}/RECORD,,\n")


def _b64(text: str) -> str:
    import base64

    return base64.urlsafe_b64encode(hashlib.sha256(text.encode()).digest()).rstrip(b"=").decode()


def _declare(folder: Path, *deps: str) -> str:
    folder.mkdir(exist_ok=True)
    (folder / "pyproject.toml").write_text(
        "[project]\nname = 'engine'\nversion = '0'\nrequires-python = '>=3.10'\n"
        f"dependencies = {json.dumps(deps)}\n[tool.uv]\npackage = false\n")
    return str(folder)


def _fake_install(folder: str, *dists: str) -> Path:
    """A finished venv on disk, without uv: real interpreter, named dists."""
    venv = Path(envinstall.venv_dir_for(folder))
    site = venv / "lib" / "python3.12" / "site-packages"
    site.mkdir(parents=True)
    (venv / "pyvenv.cfg").write_text("home = x\n")
    for dist in dists:
        info = site / f"{dist}-1.dist-info"
        info.mkdir()
        (info / "METADATA").write_text(f"Metadata-Version: 2.1\nName: {dist}\nVersion: 1\n")
        (site / f"{dist}.py").write_text("V = '1'\n")
    projectenv.write_sidecar(str(venv), folder, projectenv.state_digest(folder))
    (venv / envinstall.READY_MARKER).write_text("")
    return site


def _sync(folder: str, monkeypatch, build) -> None:
    """The worker in-process, with `build` standing in for `uv sync`."""
    monkeypatch.setattr(worker, "_build", lambda *a, **k: build())
    monkeypatch.setattr(envinstall, "_venv_runs", lambda venv: True)
    key = envinstall.venv_key_for(folder)
    worker.install(key, envinstall.progress_dir(key), folder,
                   envinstall.venv_dir_for(folder), None, sys.executable)


def _fail(message="no network", before=lambda: None):
    def build():
        before()
        raise RuntimeError(message)
    return build


def _load(folder: str):
    runner = types.SimpleNamespace(folder=folder, short="Test Engine", code="test-engine")
    w = supervisor.Worker(model="m", capability="c", runner_code="test-engine")
    return supervisor._ensure_venv(runner, w, "sys:ai-model:m"), w


def _version(python: str) -> str:
    return subprocess.run([python, "-c", "import keepdep; print(keepdep.V)"],
                          capture_output=True, text=True, check=True).stdout.strip()


@requires_uv
def test_an_engine_keeps_running_through_a_failed_update_then_takes_the_fix(tmp_path, monkeypatch):
    """The whole story through the real worker and real uv, offline."""
    house = tmp_path / "wheels"
    _wheel(house, "keepdep", "1.0")
    engine = tmp_path / "engine"
    folder = _declare(engine, "keepdep>=1")
    (engine / "uv.toml").write_text(f"no-index = true\nfind-links = [{json.dumps(str(house))}]\n")
    python, w = _load(folder)
    assert _version(python) == "1.0" and w.kept_install_error == ""

    # The app update: a manifest nothing can satisfy here.
    _declare(engine, "keepdep>=2")
    python, w = _load(folder)
    assert _version(python) == "1.0"
    assert "keepdep" in w.kept_install_error
    assert not envinstall.is_installed(folder)
    row = next(j for j in jobs.list_jobs() if j["id"] == "sys:env-update:test-engine")
    assert row["state"] == "error" and "Still using the version already installed" in row["message"]

    # Later loads use it without running uv again.
    with monkeypatch.context() as m:
        m.setattr(envinstall, "start", lambda *a, **k: pytest.fail("retried at once"))
        assert _version(_load(folder)[0]) == "1.0"

    # The next app update ships a working declaration: tried at once, and it wins.
    _wheel(house, "keepdep", "2.0")
    _declare(engine, "keepdep>=2,<3")
    python, w = _load(folder)
    assert _version(python) == "2.0" and w.kept_install_error == ""
    assert envinstall.is_installed(folder) and envinstall.last_failure(folder) is None
    assert not [j for j in jobs.list_jobs() if j["id"] == "sys:env-update:test-engine"]


def test_a_corrected_lock_alone_is_tried_at_once(tmp_path, monkeypatch):
    folder = _declare(tmp_path / "engine", "a")
    _fake_install(folder, "a")
    _declare(tmp_path / "engine", "a>=1")
    with pytest.raises(RuntimeError):
        _sync(folder, monkeypatch, _fail())
    assert envinstall.kept_python(folder)
    (tmp_path / "engine" / "uv.lock").write_text("fixed")
    assert envinstall.last_failure(folder) is None and envinstall.kept_python(folder) is None


def test_a_sync_that_changed_the_packages_is_not_an_install_to_go_back_to(tmp_path, monkeypatch):
    """And stays that way: the next clean failure would otherwise vouch for the
    half-changed packages it found."""
    folder = _declare(tmp_path / "engine", "a", "b")
    site = _fake_install(folder, "a", "b")
    with pytest.raises(RuntimeError):
        _sync(folder, monkeypatch, _fail("disk full", before=(site / "a.py").unlink))
    assert envinstall.last_failure(folder)["kept"] is False
    with pytest.raises(RuntimeError):
        _sync(folder, monkeypatch, _fail())
    assert envinstall.last_failure(folder)["kept"] is False
    assert envinstall.kept_python(folder) is None


def test_a_killed_sync_blocks_the_old_install_until_it_is_proven_untouched(tmp_path, monkeypatch):
    folder = _declare(tmp_path / "engine", "a")
    _fake_install(folder, "a")
    with pytest.raises(RuntimeError):
        _sync(folder, monkeypatch, _fail())
    assert envinstall.kept_python(folder)
    worker._open_sync(envinstall.venv_dir_for(folder))  # and then the process died
    assert envinstall.kept_python(folder) is None
    with pytest.raises(RuntimeError):
        _sync(folder, monkeypatch, _fail())
    assert envinstall.kept_python(folder)


def test_bytecode_written_by_a_running_worker_is_not_a_change(tmp_path):
    folder = _declare(tmp_path / "engine", "a")
    site = _fake_install(folder, "a")
    venv = envinstall.venv_dir_for(folder)
    before = worker.fingerprint(venv)
    (site / "__pycache__").mkdir()
    (site / "__pycache__" / "a.cpython-312.pyc").write_bytes(b"x")
    assert worker.fingerprint(venv) == before


def test_an_old_install_missing_a_new_dependency_is_not_used(tmp_path, monkeypatch):
    folder = _declare(tmp_path / "engine", "a")
    _fake_install(folder, "a")
    _declare(tmp_path / "engine", "a>=9", "brand_new[x]>=1")
    with pytest.raises(RuntimeError):
        _sync(folder, monkeypatch, _fail())
    assert envinstall.last_failure(folder)["kept"] is True
    assert envinstall.kept_python(folder) is None


def test_the_update_is_retried_after_the_window(tmp_path, monkeypatch):
    folder = _declare(tmp_path / "engine", "a")
    _fake_install(folder, "a")
    with pytest.raises(RuntimeError):
        _sync(folder, monkeypatch, _fail())
    monkeypatch.setattr(envinstall, "_KEPT_RETRY_S", -1)
    assert envinstall.kept_python(folder) is None


_REFUSAL = ("error: Distribution `mlx==0.33.0 @ registry+https://pypi.org/simple` can't be "
            "installed because it is marked as `--no-build` but has no binary distribution")


def _poisoned(tmp_path, monkeypatch) -> str:
    """An engine whose update can never install on this OS, hours ago."""
    monkeypatch.setattr(worker, "_incompatible_platform_name", lambda *a: "Windows")
    folder = _declare(tmp_path / "engine", "mlx")
    _fake_install(folder, "mlx")
    _declare(tmp_path / "engine", "mlx>=0.33")
    (Path(folder) / "uv.lock").write_text("broken\n")
    with pytest.raises(RuntimeError):
        _sync(folder, monkeypatch, _fail(_REFUSAL))
    monkeypatch.setattr(envinstall, "_KEPT_RETRY_S", -1)
    monkeypatch.setattr(envinstall, "_NO_WHEEL_RETRY_S", -1)
    return folder


def test_an_update_that_can_never_install_keeps_the_old_one_after_the_window(tmp_path, monkeypatch):
    """`start()` answers a permanent verdict from its record, so no new failure is
    written: judged by age alone the old install was refused for good."""
    folder = _poisoned(tmp_path, monkeypatch)
    monkeypatch.setattr(envinstall, "_spawn", lambda *a, **k: pytest.fail("a permanent verdict was retried"))
    for _ in range(2):
        python, w = _load(folder)
        assert python == envinstall.venv_python_for(folder) and "mlx" in w.kept_install_error


def test_a_corrected_lock_is_tried_even_after_a_permanent_verdict(tmp_path, monkeypatch):
    folder = _poisoned(tmp_path, monkeypatch)
    key = envinstall.venv_key_for(folder)
    assert envinstall._permanent_failure(key, folder)
    (Path(folder) / "uv.lock").write_text("fixed\n")
    assert envinstall._permanent_failure(key, folder) is None
    # A verdict an older app left, with no failure on file beside it.
    (Path(folder) / "uv.lock").write_text("broken\n")
    assert envinstall._permanent_failure(key, folder)
    Path(envinstall.progress_dir(key), worker._FAILURE_NAME).unlink()
    assert envinstall._permanent_failure(key, folder) is None


@pytest.mark.parametrize("table", ["_workers", "_fetch_workers"])
@pytest.mark.parametrize("proc,error", [(None, "no network"), ("running", "no network"), ("running", "")])
def test_no_retry_under_a_worker_on_the_old_install(tmp_path, monkeypatch, proc, error, table):
    folder = _declare(tmp_path / "engine", "a")
    _fake_install(folder, "a")
    _declare(tmp_path / "engine", "a>=2")
    with pytest.raises(RuntimeError):
        _sync(folder, monkeypatch, _fail())
    monkeypatch.setattr(envinstall, "_KEPT_RETRY_S", -1)
    live = supervisor.Worker(model="m0", capability="c0", runner_code="test-engine")
    live.kept_install_error, live.proc = error, proc
    monkeypatch.setitem(getattr(supervisor, table), "c0", live)
    monkeypatch.setattr(supervisor, "_alive", lambda w: w.proc is not None)
    monkeypatch.setattr(envinstall, "start", lambda *a, **k: pytest.fail("synced under a live worker"))
    assert _load(folder)[0] == envinstall.venv_python_for(folder)


def test_the_same_failure_is_said_once(tmp_path, monkeypatch):
    folder = _declare(tmp_path / "engine", "a")
    _fake_install(folder, "a")
    _declare(tmp_path / "engine", "a>=2")
    monkeypatch.setattr(envinstall, "_KEPT_RETRY_S", -1)
    monkeypatch.setattr(envinstall, "_venv_runs", lambda venv: True)
    key, said, error = envinstall.venv_key_for(folder), [], ["no network"]

    def start(*a, **k):
        with pytest.raises(RuntimeError):
            _sync(folder, monkeypatch, _fail(error[0]))
        return {"key": key, "claimed": True}

    monkeypatch.setattr(envinstall, "start", start)
    monkeypatch.setattr(supervisor, "_report",
                        lambda job, **k: said.append(k["message"]) if "title" in k else None)
    _load(folder)
    _load(folder)
    assert len(said) == 1
    error[0] = "disk full"
    _load(folder)
    assert len(said) == 2 and "disk full" in said[1]


def test_with_no_old_install_a_missing_wheel_is_not_retried_on_every_call(tmp_path, monkeypatch):
    refusal = ("error: Distribution `mlx==0.33.0 @ registry+https://pypi.org/simple` can't be "
               "installed because it is marked as `--no-build` but has no binary distribution")
    monkeypatch.setattr(worker, "_incompatible_platform_name", lambda *a: None)
    folder = _declare(tmp_path / "engine", "mlx")
    with pytest.raises(RuntimeError):
        _sync(folder, monkeypatch, _fail(refusal))
    monkeypatch.setattr(envinstall, "start", lambda *a, **k: pytest.fail("retried at once"))
    with pytest.raises(supervisor.SupervisorError, match="mlx==0.33.0"):
        _load(folder)


def test_with_no_old_install_a_network_failure_is_retried(tmp_path, monkeypatch):
    folder = _declare(tmp_path / "engine", "a")
    with pytest.raises(RuntimeError):
        _sync(folder, monkeypatch, _fail())
    assert envinstall.recent_refusal(folder) is None


def test_a_load_that_fails_on_the_old_install_names_the_failed_update(monkeypatch):
    def old_install(runner, w, job):
        w.kept_install_error = "no wheel for mlx"
        return "python"

    monkeypatch.setattr(supervisor, "_ensure_venv", old_install)
    monkeypatch.setattr(supervisor, "_spawn", lambda *a: (_ for _ in ()).throw(
        supervisor.SupervisorError("cannot import name 'x'")))
    w = supervisor.Worker(model="m", capability="c", runner_code="test-engine")
    supervisor._bring_up(types.SimpleNamespace(short="Test Engine"), w, "sys:ai-model:m")
    assert w.error.startswith("cannot import name 'x'")
    assert "previous install" in w.error and "no wheel for mlx" in w.error
