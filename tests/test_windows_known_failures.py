"""The Windows known-failures list (tests/_known_failures.py): its syntax, how
a run applies it, and that every entry still names a real test.

All of it runs on Linux. The plugin is exercised by a real pytest run over a
throwaway project with FUSED_RENDER_KNOWN_FAILURES pointing at a list, which is
the same code path Windows takes with the checked-in one."""
import ast
import os
import subprocess
import sys

import pytest

import _known_failures as kf

TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(TESTS_DIR)


def test_parse_reads_each_kind_and_ignores_comments():
    got = kf.parse("# header\n\nfail tests/a.py::t\nflaky tests/a.py::u[x-1]  # why\n"
                   "skip tests/b.py\nskip tests/a.py::v\n")
    assert got == {"fail": {"tests/a.py::t"}, "flaky": {"tests/a.py::u[x-1]"},
                   "skip": {"tests/b.py", "tests/a.py::v"}}


@pytest.mark.parametrize("text, why", [
    ("xfail tests/a.py::t\n", "expected"),
    ("fail\n", "expected"),
    ("fail tests\\a.py::t\n", "forward slashes"),
    ("fail tests/a.py\n", "only 'skip' takes a whole file"),
    ("fail tests/a.py::t\nskip tests/a.py::t\n", "already listed on line 1"),
])
def test_parse_rejects_a_malformed_list(text, why):
    with pytest.raises(ValueError, match=why):
        kf.parse(text)


def test_classify_maps_a_report_to_a_list_change():
    assert kf.classify("tests/a.py::t", "passed", "") is None
    assert kf.classify("tests/a.py::t", "skipped", "") is None
    assert kf.classify("tests/a.py::t", "failed", "assert 1 == 2") == ("add", "fail", "tests/a.py::t")
    assert kf.classify("tests/a.py::t", "failed", "[XPASS(strict)] listed") == ("drop", None, "tests/a.py::t")
    assert kf.classify("tests/a.py::t", "failed", "worker 'gw1' crashed while running") == \
        ("add", "skip", "tests/a.py::t")
    assert kf.classify("tests/a.py", "failed", "ImportError: fcntl") == ("add", "skip", "tests/a.py")


def test_install_applies_only_on_windows_or_when_pointed_at_a_list(tmp_path):
    class Manager:
        def __init__(self):
            self.registered = []

        def register(self, plugin, name):
            self.registered.append(name)

    class Config:
        rootpath = tmp_path

        def __init__(self):
            self.pluginmanager = Manager()

    config = Config()
    assert kf.install(config, platform="linux", environ={}) is None
    assert config.pluginmanager.registered == []
    assert kf.install(config, platform="win32", environ={}) is not None
    listed = tmp_path / "list.txt"
    listed.write_text("skip tests/a.py\n", encoding="utf-8")
    plugin = kf.install(config, platform="linux", environ={"FUSED_RENDER_KNOWN_FAILURES": str(listed)})
    assert plugin.entries["skip"] == {"tests/a.py"}


_PROJECT = {
    "conftest.py": (
        "import sys\n"
        f"sys.path.insert(0, {TESTS_DIR!r})\n"
        "import _known_failures\n"
        "def pytest_configure(config):\n"
        "    _known_failures.install(config)\n"),
    "tests/test_a.py": (
        "def test_passes(): pass\n"
        "def test_listed_and_fails(): assert False\n"
        "def test_listed_but_passes(): pass\n"
        "def test_unlisted_fails(): assert False\n"
        "def test_flaky(): assert False\n"
        "def test_skipped(): raise SystemExit(3)\n"),
    "tests/test_unimportable.py": "import no_such_module_on_this_os\n",
    "tests/test_skipped_file.py": "raise RuntimeError('must not be collected')\n",
}
_LIST = (
    "fail tests/test_a.py::test_listed_and_fails\n"
    "fail tests/test_a.py::test_listed_but_passes\n"
    "flaky tests/test_a.py::test_flaky\n"
    "skip tests/test_a.py::test_skipped\n"
    "skip tests/test_skipped_file.py\n")


def _run(tmp_path, listing, *extra):
    for name, body in _PROJECT.items():
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(body, encoding="utf-8")
    (tmp_path / "list.txt").write_text(listing, encoding="utf-8")
    out = tmp_path / "out.txt"
    env = {**os.environ, "FUSED_RENDER_KNOWN_FAILURES": str(tmp_path / "list.txt"),
           "FUSED_RENDER_KNOWN_FAILURES_OUT": str(out)}
    proc = subprocess.run(
        [sys.executable, "-m", "pytest", "tests", "-q", "-rA", "-p", "no:cacheprovider",
         "--continue-on-collection-errors", "-c", os.devnull, "--rootdir", str(tmp_path), *extra],
        cwd=tmp_path, env=env, capture_output=True, text=True, encoding="utf-8", timeout=120)
    return proc, out.read_text(encoding="utf-8")


@pytest.mark.parametrize("extra", [(), ("-n", "2")], ids=["serial", "xdist"])
def test_a_run_applies_the_list_and_writes_the_edit(tmp_path, extra):
    proc, suggested = _run(tmp_path, _LIST, *extra)
    summary = proc.stdout
    assert proc.returncode == 1, summary + proc.stderr
    # Listed: an expected failure, an accepted flaky failure, two skips.
    assert "XFAIL tests/test_a.py::test_listed_and_fails" in summary
    assert "XFAIL tests/test_a.py::test_flaky" in summary
    assert "SKIPPED" in summary and "must not be collected" not in summary
    # What fails the run: an unlisted failure, a listed test that now passes,
    # and a file that cannot be imported.
    assert "FAILED tests/test_a.py::test_unlisted_fails" in summary
    assert "FAILED tests/test_a.py::test_listed_but_passes" in summary
    assert "ERROR tests/test_unimportable.py" in summary
    assert suggested == (
        "# add to tests/windows_known_failures.txt (2)\n"
        "fail tests/test_a.py::test_unlisted_fails\n"
        "skip tests/test_unimportable.py\n"
        "\n"
        "# remove from tests/windows_known_failures.txt: now passing (1)\n"
        "# tests/test_a.py::test_listed_but_passes\n")


def test_a_run_is_green_once_the_list_matches(tmp_path):
    listing = (_LIST.replace("fail tests/test_a.py::test_listed_but_passes\n", "")
               + "fail tests/test_a.py::test_unlisted_fails\nskip tests/test_unimportable.py\n")
    proc, suggested = _run(tmp_path, listing)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "(0)" in suggested.splitlines()[0]


def _test_names(path):
    """Every `test_*` function name in a test file, methods included."""
    with open(path, encoding="utf-8") as f:
        tree = ast.parse(f.read())
    return {node.name for node in ast.walk(tree)
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name.startswith("test")}


def test_every_checked_in_entry_names_a_real_test():
    """A renamed or deleted test must leave the list, or the list stops meaning
    "known to fail" and starts hiding nothing."""
    entries = kf.load()
    gone = []
    for kind in kf.KINDS:
        for entry in sorted(entries[kind]):
            relpath, _, rest = entry.partition("::")
            path = os.path.join(REPO_ROOT, relpath)
            if not os.path.isfile(path):
                gone.append(f"{kind} {entry}: no such file")
            elif rest:
                name = rest.split("::")[-1].split("[", 1)[0]
                if name not in _test_names(path):
                    gone.append(f"{kind} {entry}: no test named {name}")
    assert gone == []
