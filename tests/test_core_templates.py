"""Staging of the packaged templates into ~/.fused-render/.core-templates
(fused_render/core_templates.py).

The server never reads `fused_render/templates/` directly — it reads the staged
copy. So the *staleness rule* of that copy is a correctness contract, not an
optimisation: if the marker says "already staged" when the packaged tree has
actually changed, every user keeps being served the previous release's
templates. That is exactly what happened to the theme work (12 templates edited,
`__version__` untouched, nothing re-staged), so the marker is content-sensitive:
`<version> <sha256 of the packaged tree>`.

Isolation: every test points FUSED_RENDER_HOME at tmp_path and (where it needs
to mutate the source) PACKAGE_TEMPLATES_DIR at a tiny fake tree, so the real
~/.fused-render and the real package are never touched.
"""
import os
import re
import shutil

import pytest
from fastapi.testclient import TestClient

from fused_render import core_templates
from fused_render.core_templates import ensure_core_templates
from fused_render.envinstall import READY_MARKER
from fused_render.projectenv import SIDECAR_NAME
from fused_render.server import create_app


@pytest.fixture
def staged(tmp_path, monkeypatch):
    """A throwaway home + a tiny fake packaged template tree."""
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.delenv(core_templates._OVERRIDE_ENV, raising=False)
    pkg = tmp_path / "pkg-templates"
    (pkg / "csv").mkdir(parents=True)
    (pkg / "csv" / "template.html").write_text("<html>dark only</html>", encoding="utf-8")
    (pkg / "registry.json").write_text('{".csv": ["csv"]}', encoding="utf-8")
    monkeypatch.setattr(core_templates, "PACKAGE_TEMPLATES_DIR", str(pkg))

    class Staged:
        package = pkg

        @property
        def core(self):
            return core_templates.core_templates_dir()

        def marker(self):
            with open(os.path.join(self.core, ".version"), encoding="utf-8") as f:
                return f.read().strip()

        def served(self, name="csv"):
            with open(os.path.join(self.core, name, "template.html"), encoding="utf-8") as f:
                return f.read()

    return Staged()


def test_editing_a_packaged_template_restages_without_a_version_bump(staged):
    ensure_core_templates()
    assert staged.served() == "<html>dark only</html>"

    # The exact shape of the theme bug: a template edit, no version change.
    (staged.package / "csv" / "template.html").write_text(
        '<html data-fused-theme>light + dark</html>', encoding="utf-8"
    )
    # Per-process memo; drop it to model the second app launch.
    core_templates._reset_expected_marker_cache()
    ensure_core_templates()
    assert staged.served() == '<html data-fused-theme>light + dark</html>'


def test_a_restage_carries_each_ready_venv_and_resyncs_a_changed_lock(staged):
    for name in ("same", "bumped", "unready", "nodeps"):
        (staged.package / name).mkdir()
        (staged.package / name / "uv.lock").write_text("v1", encoding="utf-8")
        if name != "nodeps":
            (staged.package / name / "pyproject.toml").write_text("[project]", encoding="utf-8")
    ensure_core_templates()
    for name in ("same", "bumped", "unready", "nodeps", "gone"):
        venv = os.path.join(staged.core, name, ".venv")
        os.makedirs(venv)
        open(os.path.join(venv, SIDECAR_NAME), "w").close()
        if name != "unready":
            open(os.path.join(venv, READY_MARKER), "w").close()
    os.makedirs(staged.core + ".staging.99999")
    (staged.package / "bumped" / "uv.lock").write_text("v2", encoding="utf-8")
    core_templates._reset_expected_marker_cache()

    ensure_core_templates()

    def venv(name, *rest):
        return os.path.join(staged.core, name, ".venv", *rest)

    assert os.path.isfile(venv("same", SIDECAR_NAME))
    assert os.path.isfile(venv("bumped", READY_MARKER))
    assert not os.path.exists(venv("bumped", SIDECAR_NAME))
    for name in ("unready", "nodeps", "gone"):
        assert not os.path.exists(venv(name))
    assert not os.path.exists(staged.core + ".staging.99999")


def test_a_dev_checkouts_venv_is_never_staged(staged):
    """`venv_dir_for` never puts a `.venv` inside the package -- a bundled
    folder is keyed to the home store precisely because that tree is
    read-only -- but a developer running `uv sync` by hand in
    `fused_render/templates/<name>/` would create one, and without the
    copytree ignore it would be swept into staging on every release-digest
    change: a multi-gigabyte tree neither the release nor a real user asked
    for."""
    venv = staged.package / "csv" / ".venv"
    (venv / "bin").mkdir(parents=True)
    (venv / "bin" / "python").write_text("not a real interpreter", encoding="utf-8")

    ensure_core_templates()

    assert not os.path.exists(os.path.join(staged.core, "csv", ".venv"))
    assert staged.served() == "<html>dark only</html>"


def test_a_dev_checkouts_venv_is_never_digested(staged, monkeypatch):
    """`_tree_digest` skips `.venv` the same way `copytree`'s `ignore` does.

    The copytree exclusion alone leaves the digest walking and sha256'ing
    every file under a dev checkout's `fused_render/templates/<name>/.venv`
    on every server start — a full multi-GB content hash paid for a
    directory that is never even staged — and any change inside that venv
    (a `uv add`, a rebuild) would flip the marker and force a full wipe +
    re-stage of every OTHER template too, since the marker is one digest over
    the whole packaged tree.
    """
    venv = staged.package / "csv" / ".venv"
    (venv / "bin").mkdir(parents=True)
    (venv / "bin" / "python").write_text("not a real interpreter", encoding="utf-8")

    ensure_core_templates()
    marker_before = staged.marker()
    core_templates._reset_expected_marker_cache()

    (venv / "bin" / "python").write_text("a different fake interpreter, still not real",
                                          encoding="utf-8")

    def boom(*args, **kwargs):
        raise AssertionError("re-staged over a change confined to .venv")

    monkeypatch.setattr(core_templates.shutil, "copytree", boom)
    monkeypatch.setattr(core_templates.shutil, "rmtree", boom)

    ensure_core_templates()
    assert staged.marker() == marker_before


def _refuse_replace(monkeypatch, times):
    """os.replace fails like Windows with a scanner holding the fresh files."""
    real = os.replace
    calls = []

    def replace(src, dst):
        calls.append(src)
        if len(calls) <= times:
            raise PermissionError(5, "Access is denied")
        return real(src, dst)

    monkeypatch.setattr(core_templates.os, "replace", replace)
    monkeypatch.setattr(core_templates.time, "sleep", lambda s: None)
    return calls


def test_a_rename_refused_for_a_moment_is_retried(staged, monkeypatch):
    calls = _refuse_replace(monkeypatch, times=2)
    ensure_core_templates()
    assert len(calls) == 3
    assert staged.served() == "<html>dark only</html>"
    assert staged.marker() == core_templates._expected_marker()


def test_a_rename_never_allowed_falls_back_to_copying(staged, monkeypatch):
    _refuse_replace(monkeypatch, times=10**6)
    ensure_core_templates()
    assert staged.served() == "<html>dark only</html>"
    assert staged.marker() == core_templates._expected_marker()
    assert not [n for n in os.listdir(os.path.dirname(staged.core)) if ".staging." in n]


def test_a_leftover_old_tree_is_overwritten_in_place(staged, monkeypatch):
    ensure_core_templates()
    (staged.package / "csv" / "template.html").write_text("<html>new</html>", encoding="utf-8")
    core_templates._reset_expected_marker_cache()
    _hold_old_tree(staged, monkeypatch)
    ensure_core_templates()
    assert staged.served() == "<html>new</html>"
    assert staged.marker() == core_templates._expected_marker()


def _hold_old_tree(staged, monkeypatch):
    """Something holds the old tree, so the wipe of the live dir removes nothing."""
    real = core_templates.shutil.rmtree

    def rmtree(path, *args, **kwargs):
        if os.fspath(path) == staged.core:
            return None
        return real(path, *args, **kwargs)

    monkeypatch.setattr(core_templates.shutil, "rmtree", rmtree)


def _restage_after_dropping_a_template(staged):
    (staged.package / "old").mkdir()
    (staged.package / "old" / "template.html").write_text("<html>old</html>", encoding="utf-8")
    ensure_core_templates()
    shutil.rmtree(staged.package / "old")
    core_templates._reset_expected_marker_cache()


def test_the_copy_fallback_removes_templates_the_release_dropped(staged, monkeypatch):
    _restage_after_dropping_a_template(staged)
    (staged.package / "csv" / "extra").mkdir()
    (staged.package / "csv" / "extra" / "a.txt").write_text("a", encoding="utf-8")
    ensure_core_templates()
    core_templates._reset_expected_marker_cache()
    shutil.rmtree(staged.package / "csv" / "extra")
    (staged.package / "csv" / "template.html").write_text("<html>v3</html>", encoding="utf-8")
    _hold_old_tree(staged, monkeypatch)
    ensure_core_templates()
    assert not os.path.exists(os.path.join(staged.core, "old"))
    assert not os.path.exists(os.path.join(staged.core, "csv", "extra"))
    assert staged.served() == "<html>v3</html>"
    assert staged.marker() == core_templates._expected_marker()


def test_the_copy_fallback_keeps_a_ready_venv_without_copying_it(staged, monkeypatch):
    (staged.package / "dep").mkdir()
    (staged.package / "dep" / "pyproject.toml").write_text("[project]", encoding="utf-8")
    ensure_core_templates()
    venv = os.path.join(staged.core, "dep", ".venv")
    os.makedirs(venv)
    open(os.path.join(venv, READY_MARKER), "w").close()
    open(os.path.join(venv, SIDECAR_NAME), "w").close()
    inode = os.stat(os.path.join(venv, READY_MARKER)).st_ino
    (staged.package / "csv" / "template.html").write_text("<html>new</html>", encoding="utf-8")
    core_templates._reset_expected_marker_cache()
    _hold_old_tree(staged, monkeypatch)
    real_copytree = shutil.copytree
    copied = []

    def copytree(src, dst, *args, **kwargs):
        ignore = kwargs.get("ignore")
        if ignore is not None and os.path.isdir(os.path.join(src, "dep")):
            copied.append(ignore(os.path.join(src, "dep"), [".venv", "pyproject.toml"]))
        return real_copytree(src, dst, *args, **kwargs)

    monkeypatch.setattr(core_templates.shutil, "copytree", copytree)
    ensure_core_templates()
    assert os.stat(os.path.join(venv, READY_MARKER)).st_ino == inode
    assert os.path.isfile(os.path.join(venv, SIDECAR_NAME))
    assert copied and ".venv" in copied[-1]
    assert staged.served() == "<html>new</html>"


def test_only_a_permission_error_is_retried(staged, monkeypatch):
    sleeps = []
    monkeypatch.setattr(core_templates.time, "sleep", sleeps.append)

    def replace(src, dst):
        raise OSError(22, "Invalid argument")

    monkeypatch.setattr(core_templates.os, "replace", replace)
    ensure_core_templates()
    assert sleeps == []
    assert staged.served() == "<html>dark only</html>"
    assert staged.marker() == core_templates._expected_marker()


def test_a_leftover_that_cannot_be_deleted_leaves_the_marker_stale(staged, monkeypatch):
    _restage_after_dropping_a_template(staged)
    (staged.package / "csv" / "template.html").write_text("<html>new</html>", encoding="utf-8")
    _hold_old_tree(staged, monkeypatch)
    real_rmtree = core_templates.shutil.rmtree

    def rmtree(path, *args, **kwargs):
        if os.path.basename(os.fspath(path)) == "old":
            raise PermissionError(5, "Access is denied")
        return real_rmtree(path, *args, **kwargs)

    monkeypatch.setattr(core_templates.shutil, "rmtree", rmtree)
    ensure_core_templates()
    assert staged.marker() != core_templates._expected_marker()
    assert staged.served() == "<html>new</html>"


def test_a_legacy_bare_version_marker_restages(staged):
    """Heals every install staged by the version-only marker logic."""
    from fused_render import __version__

    ensure_core_templates()
    core = staged.core
    # Simulate an install from before the digest: bare version, stale content.
    with open(os.path.join(core, "csv", "template.html"), "w", encoding="utf-8") as f:
        f.write("<html>stale</html>")
    with open(os.path.join(core, ".version"), "w", encoding="utf-8") as f:
        f.write(__version__)

    ensure_core_templates()
    assert staged.served() == "<html>dark only</html>"
    assert staged.marker() != __version__
    assert staged.marker().startswith(__version__ + " ")


def test_an_unchanged_tree_does_not_recopy(staged, monkeypatch):
    ensure_core_templates()

    def boom(*args, **kwargs):
        raise AssertionError("re-staged an unchanged packaged tree")

    monkeypatch.setattr(core_templates.shutil, "copytree", boom)
    monkeypatch.setattr(core_templates.shutil, "rmtree", boom)
    assert ensure_core_templates() == staged.core


def test_the_packaged_tree_is_hashed_once_per_process(staged, monkeypatch):
    """Both import-time ensure_core_templates() callers must hash the packaged
    tree once between them, not twice."""
    hashed = []
    real = core_templates._tree_digest
    monkeypatch.setattr(core_templates, "_tree_digest",
                        lambda root: hashed.append(root) or real(root))

    ensure_core_templates()  # server/templates.py:16
    ensure_core_templates()  # executor.py:41
    assert hashed == [str(staged.package)], hashed


def test_the_tree_digest_is_stable_and_order_independent(tmp_path):
    a = tmp_path / "a"
    b = tmp_path / "b"
    for root, order in ((a, ("z", "m", "a")), (b, ("a", "z", "m"))):
        for name in order:
            (root / name).mkdir(parents=True)
            (root / name / "template.html").write_text(f"<{name}>", encoding="utf-8")

    digest = core_templates._tree_digest(str(a))
    assert digest == core_templates._tree_digest(str(a)), "not stable across calls"
    assert digest == core_templates._tree_digest(str(b)), "creation order leaked in"

    (b / "a" / "template.html").write_text("<changed>", encoding="utf-8")
    assert core_templates._tree_digest(str(b)) != digest, "content change not observed"

    (a / "a" / "renamed.html").write_text("<a>", encoding="utf-8")
    os.remove(a / "a" / "template.html")
    assert core_templates._tree_digest(str(a)) != digest, "path change not observed"


def test_the_override_env_still_short_circuits(staged, monkeypatch):
    monkeypatch.setenv(core_templates._OVERRIDE_ENV, str(staged.package))
    assert ensure_core_templates() == str(staged.package)
    assert not os.path.exists(staged.core)


# ------------------------------------------------------------------ end to end


@pytest.fixture
def upgraded_install(tmp_path, monkeypatch):
    """A home staged by a PREVIOUS release, then re-entered by this one.

    This is the state every real install was in: `.core-templates/` holds the
    pre-theme templates under a bare-version `.version` marker, and the app
    starts again on the same version. Reproducing it is the whole point — the
    session's conftest home is staged fresh from the current package, so it can
    never show a staleness bug.

    Yields the core dir the server should read after `ensure_core_templates()`
    has had its say; `server.TEMPLATES_DIR` is repointed at it (the same
    module-constant seam test_templates_api.py uses for USER_TEMPLATES_DIR).
    """
    from fused_render import __version__
    from fused_render.server import templates as _server_templates

    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.delenv(core_templates._OVERRIDE_ENV, raising=False)
    core = ensure_core_templates()

    # Age the staged copy back to before the appearance work: strip the opt-in
    # attribute from every template, and leave a bare-version marker behind.
    for name in os.listdir(core):
        page = os.path.join(core, name, "template.html")
        if not os.path.isfile(page):
            continue
        with open(page, encoding="utf-8") as f:
            old = f.read()
        with open(page, "w", encoding="utf-8") as f:
            f.write(old.replace("data-fused-theme", "data-pre-theme"))
    with open(os.path.join(core, ".version"), "w", encoding="utf-8") as f:
        f.write(__version__)

    monkeypatch.setattr(_server_templates, "USER_TEMPLATES_DIR", str(tmp_path / "no-overrides"))
    monkeypatch.setattr(_server_templates, "TEMPLATES_DIR", ensure_core_templates())
    return _server_templates.TEMPLATES_DIR


def test_the_asset_mounts_read_the_templates_dir_seam(tmp_path, monkeypatch):
    """`/template-assets` and `/template-shared` must serve the STAGED dir.

    Both are `StaticFiles` mounts built inside `create_app`, so they resolve
    `TEMPLATES_DIR` exactly once — and the server<->server split re-bound that
    constant into `server/app.py` by value, which silently detached it from the
    module every other test (and the fixture above) repoints. The mounts then
    served the package directory no matter what, so a test asserting on a staged
    vendor/shared asset would have been quietly testing the package's copy: green
    for the wrong reason, which is worse than red. Same class of bug as D178's
    `_STAT_CACHE_GEN`.
    """
    from fused_render.server import templates as _server_templates

    fake = tmp_path / "staged-templates"
    (fake / "vendor").mkdir(parents=True)
    (fake / "shared").mkdir(parents=True)
    (fake / "vendor" / "marked.js").write_text("// staged vendor", encoding="utf-8")
    (fake / "shared" / "sciviz.js").write_text("// staged shared", encoding="utf-8")
    monkeypatch.setattr(_server_templates, "TEMPLATES_DIR", str(fake))

    client = TestClient(create_app(start_dir=str(tmp_path)))
    assert client.get("/template-assets/marked.js").text == "// staged vendor"
    assert client.get("/template-shared/sciviz.js").text == "// staged shared"


@pytest.mark.parametrize("template", ["text", "code"])
def test_render_serves_a_theme_aware_tier_one_template(tmp_path, upgraded_install, template):
    """The one test that reads what the server actually SENDS.

    Everything else about the appearance work (tests/test_theme.py) parses repo
    files, which is why a staging layer serving last release's copies went
    unnoticed. This goes through the real _resolve_name path and then /render,
    so it fails whenever the staged copy is stale.
    """
    from fused_render.server import templates as _server_templates

    path, error = _server_templates._resolve_name(template)
    assert error is None, error
    assert path.startswith(upgraded_install), (
        f"{template} must resolve to the staged core copy, not a user override"
    )

    client = TestClient(create_app(start_dir=str(tmp_path)))
    body = client.get("/render", params={"path": path}).text
    assert re.search(
        r'<script src="/static/runtime\.js\?v=[0-9a-f]+-[0-9a-f]+"></script>', body)
    assert "data-fused-theme" in body


def test_stage_survives_a_blocked_dir_rename(staged, monkeypatch):
    """Windows: Defender holds handles inside the fresh staging dir, so
    os.replace(dir) raises WinError 5. Retry, then fall back to a copy."""
    real = os.replace
    calls = {"n": 0}

    def blocked(src, dst):
        calls["n"] += 1
        raise PermissionError(5, "Access is denied")

    monkeypatch.setattr(core_templates.os, "replace", blocked)
    monkeypatch.setattr(core_templates.time, "sleep", lambda _s: None)
    core = ensure_core_templates()
    monkeypatch.setattr(core_templates.os, "replace", real)
    assert calls["n"] > 1
    assert os.path.isfile(os.path.join(core, "csv", "template.html"))
    assert core_templates._read_marker(core_templates._marker_path(core)) == core_templates._expected_marker()
