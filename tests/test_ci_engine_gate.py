"""The `fused-engine` job's zero-skip gate must have a true premise.

That gate greps pytest's summary for "N skipped" over three test files and fails
the job if it finds any, on the stated premise that nothing in those files has
another reason to skip — so a skip can only mean the `[fused]` extra did not take
effect. A file in that list with an ENVIRONMENT-dependent skip breaks the gate
for a reason unrelated to what it polices, and the failure lands on whoever next
touches the engine.

`tests/test_server_env_install.py` skips four tests when `shutil.which("node")`
is None (the install loader's own JS is executed under node), and the job had no
`setup-node`: it passed only because the current `ubuntu-latest` image happens to
ship node. This test makes the dependency declared rather than inherited.
"""
import os
import re
import tomllib

_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_WORKFLOW = os.path.join(_ROOT, ".github", "workflows", "test.yml")


def _workflow():
    with open(_WORKFLOW, encoding="utf-8") as f:
        return f.read()


def _fused_engine_job(src):
    """The `fused-engine:` job's text, up to the next top-level job."""
    start = src.index("\n  fused-engine:")
    rest = src[start + 1:]
    m = re.search(r"\n  [a-z][a-z0-9-]*:\n", rest)
    return rest[: m.start()] if m else rest


def _policed_files(job):
    """The test files the zero-skip gate runs."""
    return re.findall(r"tests/test_[a-z_]+\.py", job)


def test_the_zero_skip_gate_provisions_what_its_files_need():
    """Every environment dependency of a policed file must be set up by the job.

    Only node is checked because node is the only non-Python tool any of those
    files reaches for; the point is that the LIST is derived from the files rather
    than remembered, so adding a node-dependent test to a policed file (or
    policing another file that has one) fails here instead of in CI months later.
    """
    src = _workflow()
    job = _fused_engine_job(src)
    files = _policed_files(job)
    assert files, "the zero-skip gate's file list moved; this test is stale"

    needs_node = []
    for rel in files:
        with open(os.path.join(_ROOT, rel), encoding="utf-8") as f:
            body = f.read()
        if 'which("node")' in body or "which('node')" in body:
            needs_node.append(rel)

    if needs_node:
        assert "actions/setup-node" in job, (
            f"{needs_node} skip when node is missing, and the zero-skip gate turns "
            "any skip into a job failure — but the job never installs node, so it "
            "passes only while the runner image happens to ship one"
        )


def test_every_pip_install_in_ci_takes_the_locked_versions():
    """An install without uv.lock's constraints tests whatever PyPI published
    that morning, not what the packaged builds ship (D1822)."""
    lines = [l.strip() for l in _workflow().splitlines()
             if re.search(r"(^|[\s/])pip install\s", l) and not l.lstrip().startswith("#")]
    assert len(lines) >= 10, "the pip installs moved; this test is stale"
    loose = [l for l in lines if "-c \"${{ steps.locked.outputs.constraints }}\"" not in l]
    assert not loose, loose


def _root_lock():
    with open(os.path.join(_ROOT, "uv.lock"), "rb") as f:
        return tomllib.load(f)["package"]


def test_every_uv_in_ci_is_the_locked_one():
    """The release copies the runner's uv into the apps, where it builds every
    environment, so a floating setup-uv ships a uv nobody tested (D1822)."""
    locked = next(p["version"] for p in _root_lock() if p["name"] == "uv")
    github = os.path.join(_ROOT, ".github")
    found = []
    for folder, _, files in os.walk(github):
        for name in files:
            if name.endswith(".yml"):
                with open(os.path.join(folder, name), encoding="utf-8") as f:
                    for step in f.read().split("uses: astral-sh/setup-uv@")[1:]:
                        version = re.match(r"\S+\n\s+with:\n\s+version: \"([^\"]+)\"\n", step)
                        found.append((name, version and version[1]))
    assert len(found) >= 8, "the uv steps moved; this test is stale"
    assert not [f for f in found if f[1] != locked], f"set version: \"{locked}\" on each: {found}"


def _macs_without_a_wheel(packages):
    """`name==version on <arch>` for each compiled package a Mac app would have to
    build from source, or could not load on macOS 13 (build_dmg.sh's floor)."""
    from packaging.markers import Marker

    bad = []
    for package in packages:
        names = [w.get("url", "").rsplit("/", 1)[-1].removesuffix(".whl").split("-")[-3:]
                 for w in package.get("wheels", [])]
        names = [n for n in names if len(n) == 3]
        if not any("macosx" in n[2] for n in names) or any(n[2] == "any" for n in names):
            continue
        for arch in ("arm64", "x86_64"):
            env = {"sys_platform": "darwin", "platform_system": "Darwin", "os_name": "posix",
                   "platform_machine": arch, "python_version": "3.12", "python_full_version": "3.12.10",
                   "implementation_name": "cpython", "platform_python_implementation": "CPython"}
            forks = package.get("resolution-markers")
            if forks and not any(Marker(m).evaluate(env) for m in forks):
                continue
            floors = [int(major) for python, abi, platforms in names
                      if "cp312" in python or "abi3" in abi or "py3" in python
                      for major in re.findall(rf"macosx_(\d+)_\d+_(?:{arch}|universal2)", platforms)]
            if not floors or min(floors) > 13:
                bad.append(f"{package['name']}=={package['version']} on {arch}")
    return bad


def test_every_locked_package_has_a_wheel_for_both_mac_apps():
    """The Intel DMG is only built on a tag, so a bump that drops its wheel would
    otherwise be found there (D1822)."""
    packages = _root_lock()
    assert _macs_without_a_wheel(packages) == []
    crypto = [p for p in packages if p["name"] == "cryptography"]
    newest = max(crypto, key=lambda p: [int(n) for n in p["version"].split(".")])
    everywhere = {k: v for k, v in newest.items() if k != "resolution-markers"}
    assert _macs_without_a_wheel([everywhere]) == [f"cryptography=={newest['version']} on x86_64"]
