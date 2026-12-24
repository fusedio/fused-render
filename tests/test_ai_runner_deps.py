"""What a runner DECLARES has to be enough to build a venv that imports.

`uv sync` from a runner's `pyproject.toml` and the `uv.lock` beside it (D1821) is
the only thing between a fresh install and a working engine, and it is not covered
by anything else here: the venvs are built on the user's machine, and every
other AI test stubs the libraries out. So a package that resolves, downloads and
installs perfectly while being unimportable passes the entire suite — which is
exactly what shipped.

**The defect this file exists for.** `sherpa-onnx` 1.13.5 publishes TWO shapes of
wheel under one version: the `linux_armv7l` ones are self-contained (12MB, with
`libonnxruntime.so` bundled, declaring no dependencies) while every other wheel
is a ~2MB shim carrying only `_sherpa_onnx…so` and declaring
`Requires-Dist: sherpa-onnx-core==1.13.5` for the library it links against. Its
sdist's PKG-INFO declares no dependencies at all. `uv lock` produces a UNIVERSAL
resolution — one dependency set per package, for every platform at once — so it
takes a single metadata source and took the empty one: `sherpa-onnx-core` never
entered either lock, `uv sync` installed the shim without its other half, and the
first diarized transcription on either engine died with

    ImportError: dlopen(.../sherpa_onnx/lib/_sherpa_onnx.cpython-312-darwin.so):
    Library not loaded: @rpath/libonnxruntime.dylib

**Why it was not caught.** `uv pip install sherpa-onnx` resolves for the CURRENT
platform, reads the real wheel's METADATA and pulls the companion — so a hand-made
scratch venv works, every stubbed test passes, and the failure appears only in a
venv the shipped installer built. "It worked when I tested it" was true and
useless.

**What can and cannot be automated here, stated rather than implied.** The
declaration guard below is the whole of the automatic protection. A test that
built a runner venv and imported out of it was written first and then deleted:
`conftest.py` points `FUSED_RENDER_HOME` at a temp directory for the whole
session, so `envinstall.is_installed` is False for every runner and the test
skipped unconditionally — and CI could not run it anyway, having no Apple
Silicon for mlx and no appetite for a multi-minute network install per case. A
test that cannot fire is worse than no test, because it reads as protection;
that is the same rule `test_the_split_table_is_not_quietly_unused` enforces on
the table below. The from-scratch rebuild is therefore a MANUAL check, and D309
records both what it verified and that it is manual.
"""
import ast
import os
import re
import sys

import pytest


def _import_toml():
    """tomllib, with a `tomli` arm the >=3.11 floor makes unreachable.

    Same shape as `tests/test_template_locks.py`'s and
    `tests/test_bundle_contents.py`'s, and copied rather than shared for the
    reason the first of those states by cross-referencing the second: the
    duplication is deliberate and acknowledged in place. `tests/` does have a
    convention for shared helpers (`_git_repo.py`, `_theme_sources.py`, …), so
    extracting a `tests/_toml.py` would be a reasonable cleanup — but it would
    edit two suites unrelated to this branch, and `test_engine.py`'s version is
    a skipif MARKER rather than a parser accessor and would not migrate anyway.

    **A bare `import tomllib` is what this exists to prevent, and writing one
    here is what shipped a red CI.** Back when `requires-python` was >=3.10 the
    bare import raised ModuleNotFoundError at COLLECTION — erroring the whole
    module out rather than skipping it, so a dependency-integrity suite silently
    stopped running on the interpreter version most likely to catch a packaging
    bug. Local runs were on 3.12 and could not see it.

    The floor is >=3.11 now, so `tomllib` is always importable and `tomli` is no
    longer a declared dependency: the fallback and the skip are both unreachable.
    They stay as the shape that keeps a bare module-scope import from coming
    back. `allow_module_level=True` because this is called at import time, where
    a plain `pytest.skip` is an error rather than a skip.
    """
    try:
        import tomllib
    except ImportError:
        try:
            import tomli as tomllib
        except ImportError:
            pytest.skip("needs tomllib (3.11+) or the tomli package",
                        allow_module_level=True)
    return tomllib


tomllib = _import_toml()

RUNNERS_DIR = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "fused_render", "ai", "runners",
)


#: Distributions whose OWN metadata will not carry a package they need into a
#: universal lock, and the companion that therefore has to be named by hand.
#:
#: A table rather than one assertion, because this is a CLASS of packaging
#: defect and not a fact about sherpa: any project that ships both bundled and
#: split wheels under one version, or whose sdist understates its dependencies,
#: lands here. Adding the next one is a data edit.
#:
#: `reason` is what the failure message says, because the person who trips this
#: test is most likely the person about to delete the "redundant" line.
SPLIT_DISTRIBUTIONS = {
    "sherpa-onnx": {
        "companion": "sherpa-onnx-core",
        "reason": (
            "sherpa-onnx's wheels declare `Requires-Dist: sherpa-onnx-core` but "
            "its sdist declares nothing, and its linux_armv7l wheels bundle the "
            "library instead — so uv's universal lock resolves it with NO "
            "dependencies and `uv sync` installs a sherpa_onnx that cannot "
            "import (Library not loaded: @rpath/libonnxruntime.dylib). The "
            "companion holds the actual libonnxruntime and must be declared "
            "directly. It is not a duplicate; see the runner's pyproject."
        ),
    },
    "ltx-pipelines-mlx": {
        "companion": "ltx-core-mlx",
        "reason": (
            "ltx-pipelines-mlx depends on ltx-core-mlx BY NAME with no version "
            "bound — neither package is on PyPI, so the dependency can only be "
            "satisfied by a `[tool.uv.sources]` entry this folder supplies "
            "itself; upstream's own workspace mapping (a root uv.lock) is not "
            "visible from a runner's bare `uv sync`. Naming only ltx-pipelines-"
            "mlx builds a venv `uv sync` cannot resolve at all, which is a "
            "louder failure than sherpa-onnx's silent import error but the "
            "same class of defect: a project whose own metadata will not carry "
            "its other half into this folder's environment."
        ),
    },
    "onnxruntime-rocm": {
        "companion": "numpy",
        "reason": (
            "onnxruntime-rocm's wheel declares NO dependencies at all — "
            "dry-resolving `onnxruntime-rocm>=1.22,<2` against PyPI returns "
            "exactly one package, itself — where onnxruntime and "
            "onnxruntime-gpu both carry numpy in transitively. That silence "
            "is not cosmetic: `onnxruntime/__init__.py` re-raises its own "
            "capi ImportError when numpy is missing, so `import onnxruntime` "
            "fails outright, not just the array arithmetic downstream. `uv "
            "sync` still resolves and installs a complete-looking venv; the "
            "onnx_embed_rocm/ worker spawns and loads the model and only dies "
            "on the first forward pass with `ModuleNotFoundError: No module "
            "named 'numpy'`. The companion must be declared directly; see "
            "onnx_embed_rocm/pyproject.toml."
        ),
    },
}


def _declared_uv_sources(folder):
    """Every `[tool.uv.sources]` entry a runner declares, as raw dicts keyed by
    the distribution name they route."""
    with open(os.path.join(folder, "pyproject.toml"), "rb") as handle:
        data = tomllib.load(handle)
    return data.get("tool", {}).get("uv", {}).get("sources", {})


def _names_needing_build_opt_in(sources):
    """Distribution names whose `[tool.uv.sources]` entry can ONLY be
    satisfied by uv BUILDING something — never by fetching or reusing a
    prebuilt wheel — and so require the declared `allow_build` opt-in.

    Two shapes, normalized identically, the same way
    `projectenv.nonstandard_dependencies_of` already has to (see that
    function's own comment): a source is either a single table, or uv's
    platform-conditional form, a LIST of tables (each usually carrying its
    own `marker`). A bare `isinstance(entry, dict)` guard here used to skip
    the list form entirely — the exact mistake that function's comment warns
    about, re-made in this file: a future runner writing
    `pkg = [{ git = "...", marker = "sys_platform == 'darwin'" }]` sailed
    through with no opt-in required at all.

    Four keys, each checked against uv's own documented behavior rather than
    assumed from its name:

    * `git` always qualifies — there is never a wheel for a git checkout.
    * `url` qualifies only when it does NOT name a `.whl` directly:
      `{ url = "https://.../foo-1.0-py3-none-any.whl" }` installs fine under
      `--no-build` (it fetches a real wheel file), so requiring the opt-in
      for it would grant a runner a blanket build exception it does not
      need — weakening this guard rather than enforcing it. Case-insensitive
      on the extension since a URL's path segment is not guaranteed
      lowercase.
    * `path` is the same split as `url`, for the same reason: uv's own docs
      say a path source may name a wheel file, a source distribution
      archive, or a directory carrying a `pyproject.toml` — only the wheel
      form skips the build. A directory is also what `_sync_root`'s own
      docstring calls out as resolving relative to the wrong place from a
      read-only runner's mirror (`{path = ...}` resolves against the
      mirror, i.e. nowhere), which is a second, independent reason a runner
      shipping one needs eyes on it beyond this guard — but the guard only
      speaks to buildability, so only the non-`.whl` case is flagged here.
    * `workspace` always qualifies: a workspace member is, by uv's own
      documentation, always installed editable from its local source tree —
      there is no wheel form for it to fall back to, unlike `url`/`path`.
    """
    names = set()
    for name, source in sources.items():
        if isinstance(source, dict):
            entries = [source]
        elif isinstance(source, list):
            entries = [e for e in source if isinstance(e, dict)]
        else:
            continue
        for entry in entries:
            if "git" in entry:
                names.add(name)
                break
            if entry.get("workspace"):
                names.add(name)
                break
            non_wheel_file = False
            for key in ("url", "path"):
                value = entry.get(key)
                if isinstance(value, str) and not value.lower().endswith(".whl"):
                    non_wheel_file = True
                    break
            if non_wheel_file:
                names.add(name)
                break
    return names


def _declares_allow_build(folder):
    """Does this runner's manifest carry `[tool.fused-render.runner]
    allow_build = true` — the one declared opt-out of the wheels-only default
    (`fused_render.projectenv.runner_allows_build` is the real, shared
    reader; this is a from-scratch parse, on purpose, so a bug in one does
    not hide a bug in the other)."""
    with open(os.path.join(folder, "pyproject.toml"), "rb") as handle:
        data = tomllib.load(handle)
    runner = data.get("tool", {}).get("fused-render", {}).get("runner", {})
    return runner.get("allow_build") is True


def _declares_package_false(folder):
    """Does this runner's manifest carry `[tool.uv] package = false`?

    Load-bearing for `allow_build = true`, not merely conventional:
    `_env_install_worker._build` only appends `--no-install-project` alongside
    `--no-build`, never on its own (see that function's own docstring on why
    the two ride together — `--no-build` alone refuses to build the LOCAL
    PROJECT too, the instant it declares `[build-system]`, which a bare `uv
    init` scaffold does by default). So `allow_build = true` also drops
    `--no-install-project`, and WITHOUT `package = false` that re-enables
    installing the runner's own folder as a project into its venv — harmless
    for `ltx_video` only because it already declares `package = false` for an
    unrelated reason (it is a folder of scripts, not a distribution). A future
    opted-in runner that skips this table would have its own folder built and
    installed, and in a packaged app that folder is read-only.
    """
    with open(os.path.join(folder, "pyproject.toml"), "rb") as handle:
        data = tomllib.load(handle)
    return data.get("tool", {}).get("uv", {}).get("package") is False


def _runner_folders():
    return sorted(
        os.path.join(RUNNERS_DIR, name) for name in os.listdir(RUNNERS_DIR)
        if os.path.isfile(os.path.join(RUNNERS_DIR, name, "pyproject.toml"))
    )


def _declared_specifier(folder, distribution):
    """The raw version-specifier string a runner declares for one distribution
    (e.g. `">=0.15,<0.18"` for `torchao`), or None if it does not declare it."""
    with open(os.path.join(folder, "pyproject.toml"), "rb") as handle:
        data = tomllib.load(handle)
    for spec in data.get("project", {}).get("dependencies", []):
        bare = spec.split("[")[0].split(";")[0]
        name = bare
        cut = len(bare)
        for operator in ("==", ">=", "<=", "~=", "!=", ">", "<"):
            index = bare.find(operator)
            if index != -1:
                cut = min(cut, index)
        name = bare[:cut]
        if name.strip().replace("_", "-").lower() != distribution:
            continue
        return spec[cut:].strip()
    return None


def _declared(folder):
    """The distribution names a runner declares, normalized.

    Normalized because `huggingface_hub` and `huggingface-hub` are the same
    distribution to a resolver and different strings to a test — and a guard
    that can be defeated by an underscore is not a guard.
    """
    with open(os.path.join(folder, "pyproject.toml"), "rb") as handle:
        data = tomllib.load(handle)
    names = set()
    for spec in data.get("project", {}).get("dependencies", []):
        name = spec.split("[")[0].split(";")[0]
        for operator in ("==", ">=", "<=", "~=", "!=", ">", "<"):
            name = name.split(operator)[0]
        names.add(name.strip().replace("_", "-").lower())
    return names


def _declared_indexes(folder):
    """Every `[[tool.uv.index]]` table a runner declares, as raw dicts."""
    with open(os.path.join(folder, "pyproject.toml"), "rb") as handle:
        data = tomllib.load(handle)
    return data.get("tool", {}).get("uv", {}).get("index", [])


def test_there_are_runner_folders_to_check():
    """The tests below iterate a directory listing, and an empty one would make
    every parametrized case vacuously pass."""
    assert len(_runner_folders()) >= 2, RUNNERS_DIR


@pytest.mark.parametrize("folder", _runner_folders(), ids=os.path.basename)
def test_a_non_pypi_index_is_explicit(folder):
    """AI-2a's wheels-only rule, amended (D411): a non-PyPI index is
    admissible ONLY confined to the one distribution it exists for.

    `uv sync` runs bare, with no `--index`/`--extra` a caller could supply
    (PY-18), so everything about where a dependency comes from has to be
    expressible in the manifest sitting beside it — which is exactly why
    `explicit = true` matters. Without it, ANY extra index becomes a
    candidate for EVERY requirement in the graph. The removed
    `transformers_text/pyproject.toml` measured this directly (of 45 locked
    packages, 42 came from PyPI and only `torch` from the PyTorch mirror)
    precisely because its index was `explicit`; that folder went at D416 and the
    measurement stays here, since it is the evidence for the rule rather than a
    fact about torch. An index missing that flag is not a smaller version of the
    same risk — it is the mirror silently answering for packages nobody
    pointed it at, which is indistinguishable from a supply-chain substitution
    until something breaks. This is the general form of the rule
    `llamacpp_text/pyproject.toml`'s own index relies on, so the NEXT runner
    that reaches for a non-PyPI source is caught by the same check rather
    than needing a new one written for it.

    Silent on a PyPI-only runner (most of them): this asserts something about
    every DECLARED index, and a runner with none declares nothing to check —
    the same "absent rather than an empty entry" shape `engine_options.py`'s
    table uses.
    """
    for index in _declared_indexes(folder):
        url = str(index.get("url", ""))
        if "pypi.org" in url:
            continue
        assert index.get("explicit") is True, (
            f"{os.path.basename(folder)} declares the non-PyPI index {url!r} "
            f"without explicit = true — without it this index becomes a "
            f"candidate for every dependency in the graph, not only the one "
            f"it exists for."
        )


@pytest.mark.parametrize("folder", _runner_folders(), ids=os.path.basename)
def test_a_git_or_url_dependency_source_requires_the_declared_build_opt_in(folder):
    """The regression this file did not have the day the ltx_video runner
    landed: a `[tool.uv.sources]` entry routing to `git` (or a bare URL, the
    other non-wheel shape uv accepts there) can ONLY be satisfied by BUILDING
    the checkout — there is no wheel to fetch instead, ever. Every bundled
    runner installs through `ai/supervisor.py._ensure_venv`, which leaves
    `allow_build` at its default False unless the runner's OWN manifest opts
    in (`[tool.fused-render.runner] allow_build = true`,
    `projectenv.runner_allows_build`) — and under that default,
    `_env_install_worker.py` appends `--no-build` to `uv sync`, which cannot
    ever succeed against a git source. That mismatch is exactly what shipped:
    `ltx_video/pyproject.toml` named two git-sourced packages with no opt-in
    table at all, so its automatic build died on every install, for every
    packaged-app user, with no consent-and-retry prompt in that code path to
    recover with (`/api/env/install`'s explicit retry is a different, user-
    clicked flow this supervisor-driven bring-up never reaches).

    A wheels-only PyPI dependency with an ordinary version specifier needs no
    opt-in and is silent here, same shape as `test_a_non_pypi_index_is_explicit`
    above. This only fires for the one shape that is structurally
    uninstallable under the default — which is also why the opt-in is a
    manifest table read at the point of install rather than a name check in
    Python: the next runner that names a git dependency is caught by the
    same rule without anyone remembering to update a list here.

    Covers uv's platform-conditional LIST form too
    (`pkg = [{ git = "...", marker = "..." }]`, already in this repo —
    `diffusers_image_cuda/pyproject.toml`'s `torch` index selection uses the
    same shape for `[tool.uv.index]`) via `_names_needing_build_opt_in`'s
    normalization, and excludes a direct `.whl` URL (installs fine under
    `--no-build`, so it needs no exception) — see that helper's own docstring.
    """
    sources = _declared_uv_sources(folder)
    git_or_url_names = sorted(_names_needing_build_opt_in(sources))
    if not git_or_url_names:
        return
    assert _declares_allow_build(folder), (
        f"{os.path.basename(folder)} declares a git/url [tool.uv.sources] "
        f"entry for {git_or_url_names} but no "
        f"[tool.fused-render.runner] allow_build = true table — "
        f"ai/supervisor.py._ensure_venv installs every bundled runner with "
        f"allow_build defaulting to False, which makes `_env_install_worker.py` "
        f"append --no-build to `uv sync`. A git/url source can ONLY be "
        f"satisfied by building the checkout, so without the declared "
        f"opt-in this runner's automatic build is uninstallable on every "
        f"machine, every time — the exact defect ltx_video/pyproject.toml "
        f"shipped with. See that file's header comment for the worked "
        f"example and the two facts (no PyPI release; pure Python, no "
        f"compiler needed) that justify granting the opt-in at all."
    )


def test_a_runner_declaring_git_sources_and_the_build_opt_in_passes(tmp_path):
    """The positive half of the guard above, so it is not merely "nothing
    named git ever failed" — a runner that DOES the right thing must read as
    fine, not as an untested edge nobody confirmed passes."""
    (tmp_path / "pyproject.toml").write_text(
        '[project]\n'
        'name = "fake-runner"\n'
        'dependencies = ["some-pkg"]\n\n'
        '[tool.uv.sources]\n'
        'some-pkg = { git = "https://example.com/repo", '
        'rev = "8ebae0a7cb08312fbf884790b91b4d155e714cdc" }\n\n'
        '[tool.fused-render.runner]\n'
        'allow_build = true\n')
    sources = _declared_uv_sources(str(tmp_path))
    assert "some-pkg" in sources
    assert _declares_allow_build(str(tmp_path))


def test_a_runner_declaring_git_sources_without_the_opt_in_fails_the_guard(tmp_path):
    """The failure half, written directly against the synthetic manifest
    rather than only inferred from the positive case — a runner that forgets
    the table must read as broken, which is what this codifies as a
    reusable assertion the parametrized test above also makes."""
    (tmp_path / "pyproject.toml").write_text(
        '[project]\n'
        'name = "fake-runner"\n'
        'dependencies = ["some-pkg"]\n\n'
        '[tool.uv.sources]\n'
        'some-pkg = { git = "https://example.com/repo", '
        'rev = "8ebae0a7cb08312fbf884790b91b4d155e714cdc" }\n')
    sources = _declared_uv_sources(str(tmp_path))
    assert "some-pkg" in sources
    assert not _declares_allow_build(str(tmp_path))


def test_a_list_form_git_source_still_requires_the_opt_in():
    """The bug this file's guard exists to catch, reproduced directly against
    `_names_needing_build_opt_in`: uv's platform-conditional LIST form
    (`pkg = [{ git = "...", marker = "..." }]`) names a git source exactly as
    much as the single-table form does, and a bare `isinstance(entry, dict)`
    guard — the mistake `projectenv.nonstandard_dependencies_of`'s own
    comment warns was already made once — would skip it entirely, reading a
    runner with this shape as needing no opt-in when uv still shells out to
    git for it."""
    sources = {
        "some-pkg": [
            {"git": "https://example.com/repo", "marker": "sys_platform == 'darwin'"},
        ],
    }
    assert _names_needing_build_opt_in(sources) == {"some-pkg"}


def test_a_direct_wheel_url_source_does_not_require_the_opt_in():
    """A `[tool.uv.sources]` entry of `{ url = "https://.../foo-1.0-py3-none-
    any.whl" }` is a wheel and installs fine under `--no-build` — treating it
    as build-only would force a runner to accept a blanket build exception it
    does not need, which weakens the guard rather than enforcing it."""
    sources = {
        "some-pkg": {"url": "https://example.com/dist/foo-1.0-py3-none-any.whl"},
    }
    assert _names_needing_build_opt_in(sources) == set()


def test_a_non_wheel_url_source_still_requires_the_opt_in():
    """The other half of the URL split: a bare URL that is NOT a `.whl` (an
    sdist tarball, a bare repo archive) can only be satisfied by building it,
    same as a `git` source."""
    sources = {
        "some-pkg": {"url": "https://example.com/dist/foo-1.0.tar.gz"},
    }
    assert _names_needing_build_opt_in(sources) == {"some-pkg"}


def test_a_direct_wheel_path_source_does_not_require_the_opt_in():
    """The same split `url` gets, for `path`: uv's own docs say a `path`
    source may name a wheel file directly, and that form skips the build
    exactly like a `url` one does."""
    sources = {
        "some-pkg": {"path": "../dist/foo-1.0-py3-none-any.whl"},
    }
    assert _names_needing_build_opt_in(sources) == set()


def test_a_directory_path_source_requires_the_opt_in():
    """The hole this file's guard used to have (finding C): a `path` source
    naming a DIRECTORY (or a non-wheel archive) can only be satisfied by uv
    building it, same as `git` and a non-wheel `url` — and, per `_sync_root`'s
    own docstring, a relative one also resolves against a read-only runner's
    MIRROR rather than the project dir, i.e. nowhere. Either way it is not a
    shape `--no-build` can ever satisfy, so it needs the same declared
    opt-in."""
    sources = {
        "some-pkg": {"path": "../vendored/some-pkg"},
    }
    assert _names_needing_build_opt_in(sources) == {"some-pkg"}


def test_a_workspace_source_requires_the_opt_in():
    """The other hole this file's guard used to have: `{ workspace = true }`
    has no wheel form at all — uv's own docs say a workspace member is
    always installed editable from its local source tree — so it needs the
    opt-in unconditionally, unlike `url`/`path` which both have a wheel
    escape hatch."""
    sources = {
        "some-pkg": {"workspace": True},
    }
    assert _names_needing_build_opt_in(sources) == {"some-pkg"}


@pytest.mark.parametrize("folder", _runner_folders(), ids=os.path.basename)
def test_an_opted_in_runner_also_declares_package_false(folder):
    """`allow_build = true` does not only permit a source build — it also
    drops `--no-install-project` (`_env_install_worker._build` appends the
    two together, only under `if not allow_build`), which re-enables
    installing the runner's OWN folder as a project into its venv. That is
    harmless only when the folder also declares `[tool.uv] package = false`
    (a folder of scripts, not a distribution) — `ltx_video/pyproject.toml`
    does, but only by what its own header comment calls an accident nothing
    enforced. A future runner that opts into a source build without also
    declaring `package = false` would have its own folder built and
    installed — and in a packaged app that folder is read-only. This turns
    that accident into a checked rule."""
    if not _declares_allow_build(folder):
        return
    assert _declares_package_false(folder), (
        f"{os.path.basename(folder)} declares [tool.fused-render.runner] "
        f"allow_build = true but not [tool.uv] package = false. "
        f"allow_build also drops --no-install-project (they ride together in "
        f"_env_install_worker._build), which re-enables installing this "
        f"folder's OWN project into its venv — safe only when the folder "
        f"declares itself not a distribution via package = false."
    )


def test_allow_build_without_package_false_fails_the_invariant(tmp_path):
    """The failure half of the invariant above, against a synthetic manifest:
    a runner that opts into allow_build but forgets package = false must read
    as broken."""
    (tmp_path / "pyproject.toml").write_text(
        '[project]\n'
        'name = "fake-runner"\n'
        'dependencies = ["some-pkg"]\n\n'
        '[tool.uv.sources]\n'
        'some-pkg = { git = "https://example.com/repo", '
        'rev = "8ebae0a7cb08312fbf884790b91b4d155e714cdc" }\n\n'
        '[tool.fused-render.runner]\n'
        'allow_build = true\n')
    assert _declares_allow_build(str(tmp_path))
    assert not _declares_package_false(str(tmp_path))


def test_allow_build_with_package_false_passes_the_invariant(tmp_path):
    """The positive half, against a synthetic manifest shaped like
    `ltx_video/pyproject.toml`."""
    (tmp_path / "pyproject.toml").write_text(
        '[project]\n'
        'name = "fake-runner"\n'
        'dependencies = ["some-pkg"]\n\n'
        '[tool.uv]\n'
        'package = false\n\n'
        '[tool.uv.sources]\n'
        'some-pkg = { git = "https://example.com/repo", '
        'rev = "8ebae0a7cb08312fbf884790b91b4d155e714cdc" }\n\n'
        '[tool.fused-render.runner]\n'
        'allow_build = true\n')
    assert _declares_allow_build(str(tmp_path))
    assert _declares_package_false(str(tmp_path))


@pytest.mark.parametrize("folder", _runner_folders(), ids=os.path.basename)
def test_a_runner_naming_a_split_distribution_names_its_other_half(folder):
    """The guard against `uv sync` building a venv that cannot import.

    Both whisper runners declare `sherpa-onnx` for diarization, and both need
    the companion for the same reason — "identical on both engines" (AI-10c)
    includes being installable on both. This iterates every runner rather than
    naming the two, so a third runner that reaches for sherpa gets the same
    answer without anyone remembering.
    """
    declared = _declared(folder)
    for primary, entry in SPLIT_DISTRIBUTIONS.items():
        if primary not in declared:
            continue
        assert entry["companion"] in declared, (
            f"{os.path.basename(folder)} declares {primary} without "
            f"{entry['companion']}.\n\n{entry['reason']}")


def test_sherpa_onnx_pins_split_between_whisper_and_tts():
    """The two whisper runners ride sherpa-onnx 2.x; the Kokoro runner stays on 1.x.

    sherpa-onnx 2.0 removed espeak-ng (k2-fsa/sherpa-onnx#4055), so Kokoro
    skips every word its lexicon lacks (measured on 2.0.4: a sentence of rare
    names speaks only its dictionary words). Per-runner venvs make the split
    possible; a tidy-up that "aligns" the pins would silently drop words from
    speech, so the split is pinned here until a release restores the fallback.
    """
    spec = lambda name: _declared_specifier(os.path.join(RUNNERS_DIR, name), "sherpa-onnx")
    assert spec("faster_whisper") == ">=2.0.4,<3"
    assert spec("mlx_whisper") == ">=2.0.4,<3"
    assert spec("sherpa_tts") == ">=1.13,<2"


# -- the three diffusers_image* manifests' dependency parity -----------------
#
# Same shape as the onnx_embed three-way check below, for the same reason: these
# three folders are declared, in their own header comments, to be one
# dependency list with only `torch` (and ROCm's extra `triton-rocm`, which
# rides in for the reason that folder's header explains) swapped per hardware.
# A hand-maintained list that drifts between them would mean "which engine
# row the user picked" quietly also means "which quantization backends are
# available" — which is exactly the shape of the bitsandbytes omission this
# suite exists to catch: it was missing from all three, so nothing here would
# have caught it landing in only one or two either.
_DIFFUSERS_IMAGE_FOLDERS = ("diffusers_image", "diffusers_image_cuda",
                            "diffusers_image_rocm")

#: Names legitimately absent from the comparison because they encode WHERE
#: torch comes from rather than WHAT the runner needs: `torch` itself is
#: pinned identically in all three but sourced from a different index per
#: folder, and `triton-rocm` exists only because ROCm's torch wheel declares
#: it as a transitive dependency PyPI cannot satisfy (see
#: `diffusers_image_rocm/pyproject.toml`'s header) — it has no counterpart to
#: agree with on the other two folders by construction, not by drift.
_DIFFUSERS_IMAGE_HARDWARE_SPECIFIC = {"torch", "triton-rocm"}


# The vision pair has the same shape, for the same reason: the CUDA folder is
# declared to be the CPU folder's dependency list with only where `torch` comes
# from changed.
_VISION_TORCH_FOLDERS = ("vision_torch", "vision_torch_cuda")
_VISION_TORCH_HARDWARE_SPECIFIC = {"torch"}


@pytest.mark.parametrize(
    "folders, hardware_specific",
    [pytest.param(_DIFFUSERS_IMAGE_FOLDERS, _DIFFUSERS_IMAGE_HARDWARE_SPECIFIC,
                  id="diffusers-image-beyond-torch-and-triton"),
     pytest.param(_VISION_TORCH_FOLDERS, _VISION_TORCH_HARDWARE_SPECIFIC,
                  id="vision-torch-beyond-torch")])
def test_sibling_manifests_agree_beyond_their_hardware_specific_lines(
        folders, hardware_specific):
    """The diffusers-image case: the guard the bitsandbytes bug needed and did not have.

    `tonera/FLUX.2-klein-4B-int8-diffusers` — the sole `diffusers-image`
    suggestion at the time, and then the recommended one — ships a torchao
    transformer AND a bitsandbytes-NF4 text encoder, so all three folders
    need both quantization backends or that model fails with an ImportError
    raised before the transformer is ever built (see `catalog.py`'s entry).
    The recommended flag has since moved to the SDNQ row, which does not
    weaken this guard at all: the parity it checks is now needed by THREE
    backends rather than two, since the default model's own quantizer is the
    `sdnq` line and a folder that missed it would break the default rather
    than an alternative. `bitsandbytes` could have been added to one
    folder and forgotten in the other two — the venvs are built independently
    on the user's machine, so nothing short of this comparison would notice —
    and this test exists so that class of drift is a red CI line instead of a
    hardware-specific failure report.
    """
    shared = None
    for name in folders:
        declared = _declared(os.path.join(RUNNERS_DIR, name))
        rest = sorted(d for d in declared if d not in hardware_specific)
        if shared is None:
            shared = rest
        assert rest == shared, name


def test_the_vision_folders_pin_torch_to_the_same_specifier():
    cpu, cuda = (_declared_specifier(os.path.join(RUNNERS_DIR, n), "torch")
                 for n in _VISION_TORCH_FOLDERS)
    assert cpu == cuda


def test_only_the_cpu_vision_folder_names_an_index_for_torch():
    """PyPI's Linux wheel IS the CUDA build, so the CUDA folder names no index
    and no source; the CPU folder names exactly the `pytorch-cpu` one."""
    cpu = os.path.join(RUNNERS_DIR, "vision_torch")
    cuda = os.path.join(RUNNERS_DIR, "vision_torch_cuda")
    assert [i["name"] for i in _declared_indexes(cpu)] == ["pytorch-cpu"]
    assert _declared_indexes(cuda) == []
    assert not _declared_uv_sources(cuda)


def test_the_diffusers_image_manifests_ceiling_torchao_below_the_broken_release():
    """`tonera/FLUX.2-klein-4B-int8-diffusers` — a `diffusers-image`
    suggestion, and the recommended one until the SDNQ row took that — fails
    to load on torchao 0.18.0 with
    `ValueError: Failed to create instance of Int8WeightOnlyConfig: version 1
    of Int8WeightOnlyConfig has been removed, please use version 2`, because
    that repo's `transformer/config.json` serializes its
    `Int8WeightOnlyConfig` at `_version: 1` and 0.18.0 is the first torchao
    release that refuses to deserialize that version at all (0.15.0 through
    0.17.0 only warn). The `version: 1` lives in a third-party Hub repo, not
    in this codebase, so there is nothing to fix here except keep torchao
    below 0.18 — and no test in this suite loads a real model over the
    network, so THIS specifier is the only thing standing between a future
    `torchao<1`-style bump and a suggestion that cannot load — and it is the
    only route to this pipeline for a user who cannot take the `sdnq`
    dependency the recommended row now needs. See the
    `torchao` entry in `diffusers_image/pyproject.toml`'s header for the
    full account.
    """
    try:
        from packaging.specifiers import SpecifierSet
    except ImportError:
        SpecifierSet = None

    for name in _DIFFUSERS_IMAGE_FOLDERS:
        folder = os.path.join(RUNNERS_DIR, name)
        specifier = _declared_specifier(folder, "torchao")
        assert specifier, f"{name} no longer declares torchao at all"
        if SpecifierSet is not None:
            assert "0.18.0" not in SpecifierSet(specifier), (
                f"{name} declares torchao{specifier}, which admits 0.18.0 — "
                f"that release deserializes the recommended diffusers-image "
                f"model's Int8WeightOnlyConfig(version=1) into a ValueError "
                f"instead of loading it. Keep the ceiling below 0.18."
            )
        else:
            assert "<0.18" in specifier, (
                f"{name} declares torchao{specifier}, which does not "
                f"plainly exclude 0.18.0 — that release breaks the "
                f"recommended diffusers-image model's quantized transformer."
            )


def test_the_diffusers_image_manifests_declare_sdnq_and_ceiling_it_below_0_4():
    """`Disty0/FLUX.2-klein-4B-SDNQ-4bit-dynamic` is a `diffusers-image`
    suggestion whose every component config carries `"quant_method": "sdnq"`,
    and diffusers 0.39 had no quantizer for that name (0.41+ ships one natively) — its
    `quantizers/auto.py` mapping knows autoround, bitsandbytes, gguf, modelopt,
    quanto and torchao. The package supplies one by MUTATING that mapping at
    import (`AUTO_QUANTIZER_MAPPING["sdnq"] = SDNQQuantizer`, plus the
    transformers twin), which `torch_image._register_extra_quantizers()`
    triggers.

    Two things are pinned here, for the same reason the torchao test above
    pins one: no test in this suite loads a real model over the network, so a
    specifier is the only guard.

    * **Declared at all**, in all three folders — the parity test above only
      proves the three AGREE, so removing the line from all three would sail
      past it while making a suggested model unloadable everywhere at once.
    * **Below 0.4.** (Widened from 0.3 after sdnq 0.3.1 was load-gated on
      diffusers 0.43: it registers and renders every SDNQ row.) The registration mutates a mapping that is not diffusers'
      public API, and sdnq is a young project (0.2.1 through 0.3.1 at the time
      of writing). A minor bump is where a project that young rearranges its
      own module layout, and the failure mode is a silent no-registration
      followed by an unknown-`quant_method` error at load — so this ceiling is
      deliberately tighter than the `bitsandbytes<1` beside it.
    """
    try:
        from packaging.specifiers import SpecifierSet
    except ImportError:
        SpecifierSet = None

    for name in _DIFFUSERS_IMAGE_FOLDERS:
        folder = os.path.join(RUNNERS_DIR, name)
        specifier = _declared_specifier(folder, "sdnq")
        assert specifier, (
            f"{name} does not declare sdnq — without it "
            f"`Disty0/FLUX.2-klein-4B-SDNQ-4bit-dynamic` fails to load with an "
            f"unknown quantization method, on every platform at once."
        )
        if SpecifierSet is not None:
            assert "0.4.0" not in SpecifierSet(specifier), (
                f"{name} declares sdnq{specifier}, which admits 0.4.0 — that "
                f"minor may move the module whose import registers the "
                f"quantizer, and nothing here would notice until a load "
                f"failed. Keep the ceiling below 0.4."
            )
        else:
            assert "<0.4" in specifier, (
                f"{name} declares sdnq{specifier}, which does not plainly "
                f"exclude 0.4.0."
            )


def test_the_diffusers_image_manifests_cap_torch_below_2_16_and_declare_torchvision():
    """torch 2.16 drops `torch.jit.script`, which diffusers' Kolors text encoder
    applies at import: `from diffusers import AutoPipelineForText2Image` raises
    on it (probed on diffusers 0.41 and 0.43). And FLUX 3 klein's Qwen3-VL
    processor needs torchvision to import at all."""
    for name in _DIFFUSERS_IMAGE_FOLDERS:
        folder = os.path.join(RUNNERS_DIR, name)
        assert "<2.16" in _declared_specifier(folder, "torch").replace(" ", ""), name
        assert _declared_specifier(folder, "torchvision"), name


def test_the_split_table_is_not_quietly_unused():
    """A table nothing matches is a guard that has silently stopped guarding —
    the dependency renamed, the runner deleted, the entry left behind reading
    as protection. At least one runner must exercise each entry."""
    everything = set()
    for folder in _runner_folders():
        everything |= _declared(folder)
    for primary in SPLIT_DISTRIBUTIONS:
        assert primary in everything, (
            f"nothing declares {primary} any more — delete its entry rather "
            f"than leaving a rule that cannot fire")


# -- the onnx_embed* three-way manifest parity (the numpy regression itself) ---
#
# `SPLIT_DISTRIBUTIONS` above catches "this distribution's own metadata won't
# carry a needed package". The two tests below catch the other half of the
# same numpy bug: a manifest can be short a package `runners/onnx_embed.py`
# itself imports directly, with no distribution's metadata to blame at all —
# and with three near-identical manifests, a hand-copied list is exactly what
# lets one of them fall behind the other two unnoticed.

_ONNX_EMBED_FOLDERS = ("onnx_embed", "onnx_embed_cuda", "onnx_embed_rocm")

_ONNX_EMBED_WORKER_PATH = os.path.join(RUNNERS_DIR, "onnx_embed.py")

#: Import names whose PyPI distribution name is not the import name itself.
#: Everything `runners/onnx_embed.py` imports besides `PIL` happens to match
#: its distribution 1:1 once `_declared`'s own normalization (underscores to
#: hyphens, lowercased) is applied.
_IMPORT_TO_DISTRIBUTION = {"PIL": "pillow"}

#: Local, same-folder modules `onnx_embed.py` imports off `sys.path` rather
#: than off PyPI — not something any manifest should ever list.
_ONNX_EMBED_LOCAL_MODULES = {"embed_common", "formats", "worker_base"}

#: The one import name legitimately satisfied by a distribution whose name it
#: is only a PREFIX of: `import onnxruntime` is answered by whichever of
#: `onnxruntime` / `onnxruntime-gpu` / `onnxruntime-rocm` a given folder
#: declares. Nothing else gets this
#: leniency — a generic prefix match would also let a declared `pillow-heif`
#: silently stand in for an imported `pillow`, which is the exact shape of
#: hole the second test below exists to close.
_PREFIX_MATCHED_IMPORT = "onnxruntime"


def _third_party_imports(*paths):
    """Every top-level module `runners/onnx_embed.py` imports, module-level or
    lazily inside a function, that is neither stdlib nor one of this runner's
    own sibling files — parsed with `ast`, not copied by eye, because a
    hand-copied list is exactly what let `numpy` go undeclared in the first
    place."""
    names = set()
    for path in paths:
        with open(path) as handle:
            tree = ast.parse(handle.read())
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    names.add(alias.name.split(".")[0])
            elif isinstance(node, ast.ImportFrom):
                if node.level == 0 and node.module:
                    names.add(node.module.split(".")[0])
    names -= sys.stdlib_module_names
    names -= _ONNX_EMBED_LOCAL_MODULES | {"torch_vision"}
    return {_IMPORT_TO_DISTRIBUTION.get(name, name) for name in names}


def test_the_three_onnx_embed_manifests_agree_beyond_their_onnxruntime_line():
    """The three `onnx_embed*` folders' dependency sets are meant to be one set
    with a single distribution swapped — the manifests say so themselves. If a
    dependency is added or dropped in one folder and not the other two,
    "which hardware" quietly starts also meaning "which tokenizer"."""
    shared = None
    for name in _ONNX_EMBED_FOLDERS:
        declared = _declared(os.path.join(RUNNERS_DIR, name))
        rest = sorted(d for d in declared if not d.startswith("onnxruntime"))
        if shared is None:
            shared = rest
        assert rest == shared, name


@pytest.mark.parametrize(
    "folders, bodies",
    [pytest.param(_ONNX_EMBED_FOLDERS, (_ONNX_EMBED_WORKER_PATH,), id="onnx-embed"),
     pytest.param(_VISION_TORCH_FOLDERS,
                  tuple(os.path.join(RUNNERS_DIR, f)
                        for f in ("torch_vision.py", "embed_common.py")),
                  id="vision-torch")])
def test_every_third_party_import_of_a_shared_body_is_declared_in_all_siblings(folders, bodies):
    """The regression itself: `onnx_embed.py` is free to `import` anything, but
    only `onnxruntime`'s own transitive dependencies rode along for free — and
    `onnxruntime-rocm` declares NONE (see `SPLIT_DISTRIBUTIONS` above), so a
    name the mainline wheel happened to pull (this is how `numpy` went
    missing) is invisible on every other distribution and fatal on that one.
    Every third-party import this runner makes, lazy ones included, must be a
    distribution named in all three manifests — matched EXACTLY, except for
    `onnxruntime` itself (see `_PREFIX_MATCHED_IMPORT`)."""
    imported = _third_party_imports(*bodies)
    assert imported, "the parser found nothing — it is broken, not the runner"
    for name in folders:
        declared = _declared(os.path.join(RUNNERS_DIR, name))
        missing = set()
        for imp in imported:
            normalized = imp.replace("_", "-").lower()
            if normalized == _PREFIX_MATCHED_IMPORT:
                if not any(d.startswith(normalized) for d in declared):
                    missing.add(imp)
            elif normalized not in declared:
                missing.add(imp)
        assert not missing, f"{name}: undeclared imports {missing}"


_MLX_WHISPER_BODIES = ("mlx_whisper/worker.py", "worker_base.py", "stt_common.py",
                       "vad.py", "diarize.py", "partial.py", "formats.py")


def test_mlx_whisper_keeps_torch_out_of_its_venv():
    """`mlx-whisper` declares `torch` for its checkpoint converter only, and that
    one wheel was half the venv and most of every rebuild's download — the wait
    users saw after an update moved the venv. The manifest overrides it away;
    this pins both halves: the override stays, and nothing the runner runs
    starts importing torch (which would then be missing at transcribe time)."""
    with open(os.path.join(RUNNERS_DIR, "mlx_whisper", "pyproject.toml"), "rb") as handle:
        overrides = tomllib.load(handle)["tool"]["uv"].get("override-dependencies", [])
    assert "torch; sys_platform == 'never'" in overrides
    for body in _MLX_WHISPER_BODIES:
        with open(os.path.join(RUNNERS_DIR, body)) as handle:
            tree = ast.parse(handle.read())
        for node in ast.walk(tree):
            names = ([a.name for a in node.names] if isinstance(node, ast.Import)
                     else [node.module or ""] if isinstance(node, ast.ImportFrom) else [])
            assert not any(n.split(".")[0] == "torch" for n in names), \
                f"{body} imports torch, which the mlx_whisper venv no longer installs"


# --- the shipped locks (D1821) ----------------------------------------------
#
# To move a runner's versions on purpose, in that runner's folder:
#     uv lock --python 3.12 --upgrade-package '<name><=<version>'
# then install from the lock, run the engine once, and commit it. Leave
# `pyproject.toml` alone unless its range must change: its bytes key the venv, so
# any edit, a comment included, rebuilds that engine on every user's machine.

#: The macOS versions the Apple Silicon engines are installed on, oldest first,
#: by the Darwin kernel version a marker sees (`platform_release`; D1826).
_MACOS_BY_DARWIN = {"23.0.0": 14, "24.0.0": 15, "25.0.0": 26}


def _applies(marker, darwin, **machine):
    """Whether a marker holds on that Mac (or on `machine`), in the Python 3.12 the
    runners use."""
    from packaging.markers import Marker

    return not marker or Marker(str(marker)).evaluate({
        "platform_release": darwin, "sys_platform": "darwin", "platform_system": "Darwin",
        "platform_machine": "arm64", "os_name": "posix", "python_version": "3.12",
        "python_full_version": "3.12.10", "implementation_name": "cpython",
        "platform_python_implementation": "CPython", **machine})


def _lock(folder):
    with open(os.path.join(folder, "uv.lock"), "rb") as handle:
        return tomllib.load(handle)


def _packages_a_mac_cannot_install(lock):
    """`name==version on macOS N` for each locked package the runners' Python 3.12
    can install from a wheel on some Apple Silicon Mac, but not on that one.

    A package locked at several versions carries `resolution-markers`, and a Mac
    installs only the version whose markers hold there."""
    stranded = []
    for package in lock.get("package", []):
        newest_needed = []
        for wheel in package.get("wheels", []):
            name = wheel.get("url", wheel.get("filename", "")).rsplit("/", 1)[-1]
            python, abi, platforms = name.removesuffix(".whl").split("-")[-3:]
            if platforms == "any":
                newest_needed.append(0)
                continue
            if not ("cp312" in python or "abi3" in abi or "py3" in python):
                continue
            newest_needed += [int(major) for major in re.findall(
                r"macosx_(\d+)_\d+_(?:arm64|universal2)", platforms)]
        forks = package.get("resolution-markers") or [None]
        stranded += [f"{package['name']}=={package['version']} on macOS {macos}"
                     for darwin, macos in _MACOS_BY_DARWIN.items()
                     if newest_needed and min(newest_needed) > macos
                     and any(_applies(fork, darwin) for fork in forks)]
    return stranded


@pytest.mark.parametrize("folder", _runner_folders(), ids=os.path.basename)
def test_a_runner_ships_a_lock_that_matches_its_manifest(folder):
    """No lock, or one behind its manifest, and uv picks versions from PyPI on the
    user's machine on the day they first use the engine."""
    from packaging.requirements import Requirement
    from packaging.specifiers import SpecifierSet

    name = os.path.basename(folder)
    assert os.path.isfile(os.path.join(folder, "uv.lock")), (
        f"{name} ships no uv.lock; run `uv lock --python 3.12` in its folder")
    with open(os.path.join(folder, "pyproject.toml"), "rb") as handle:
        manifest = tomllib.load(handle)

    def where(marker):
        return (*(_applies(marker, darwin) for darwin in _MACOS_BY_DARWIN),
                _applies(marker, "6.8.0", sys_platform="linux", platform_system="Linux",
                         platform_machine="x86_64"),
                _applies(marker, "11", sys_platform="win32", platform_system="Windows",
                         platform_machine="AMD64", os_name="nt"))

    declared = {(r.name.replace("_", "-").lower(), r.specifier, where(r.marker))
                for r in map(Requirement, manifest["project"]["dependencies"])}
    roots = [p for p in _lock(folder)["package"] if p.get("source", {}).get("virtual") == "."]
    assert len(roots) == 1
    locked = {(d["name"], SpecifierSet(d.get("specifier", "")), where(d.get("marker")))
              for d in roots[0]["metadata"]["requires-dist"]}
    assert locked == declared, f"{name}/uv.lock is behind its pyproject.toml; re-run `uv lock`"


@pytest.mark.parametrize("folder", _runner_folders(), ids=os.path.basename)
def test_a_lock_installs_on_every_macos(folder):
    """mlx 0.33.0 published wheels for macOS 15 and later only, and every fresh
    install of an MLX engine on macOS 14 failed until the versions were locked."""
    assert not _packages_a_mac_cannot_install(_lock(folder))


def test_the_macos_check_catches_the_release_that_broke_it():
    def mlx(version, *tags, on=None):
        package = {"name": "mlx", "version": version, "wheels": [
            {"url": f"https://x/mlx-1-cp312-cp312-macosx_{t}_arm64.whl"} for t in tags]}
        return {**package, "resolution-markers": [on]} if on else package

    linux = {"name": "onnxruntime-gpu", "version": "1", "wheels": [
        {"url": "https://x/gpu-1-cp312-cp312-manylinux_2_28_x86_64.whl"}]}
    old, new = ("14_0", "15_0"), ("15_0", "26_0")
    before, after = "platform_release < '24'", "platform_release >= '24'"

    def bad(*packages):
        return _packages_a_mac_cannot_install({"package": [*packages, linux]})

    assert bad(mlx("0.32.5", *old)) == []
    assert bad(mlx("0.33.0", *new)) == ["mlx==0.33.0 on macOS 14"]
    # Split by macOS (D1826): 0.33 is fine on 15 and later, and only there.
    assert bad(mlx("0.32.5", *old, on=before), mlx("0.33.0", *new, on=after)) == []
    assert bad(mlx("0.33.0", *new, on=before), mlx("0.33.1", *new, on=after)) == [
        "mlx==0.33.0 on macOS 14"]
    assert bad(mlx("0.32.5", *old, on="platform_release < '23'"),
               mlx("0.33.0", *new, on="platform_release >= '23'")) == ["mlx==0.33.0 on macOS 14"]


def test_mlx_whisper_takes_the_mlx_its_macos_can_run():
    """0.33 has no macOS 14 wheel; macOS 15 and later get it (D1826)."""
    lock = _lock(os.path.join(RUNNERS_DIR, "mlx_whisper"))
    for name in ("mlx", "mlx-metal"):
        picked = {macos: [p["version"].rsplit(".", 1)[0] for p in lock["package"]
                          if p["name"] == name
                          and any(_applies(m, darwin) for m in p["resolution-markers"])]
                  for darwin, macos in _MACOS_BY_DARWIN.items()}
        assert picked == {14: ["0.32"], 15: ["0.33"], 26: ["0.33"]}
