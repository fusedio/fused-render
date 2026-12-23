#!/usr/bin/env bash
# Build Fused Render.app + a
# distributable DMG via py2app (SPEC §12, D33-D35).
#
# Pipeline: pick/bootstrap a FRAMEWORK-build python (py2app needs one to
# produce a real standalone bundle, see the note below) -> build the wheel
# once (dist/*.whl) -> build a venv on it -> pip install that wheel
# [bundled,app] + py2app + dmgbuild into the venv -> generate the app icon ->
# run py2app -> build + seat the Chromium engine (4e-bis) -> codesign -> dmgbuild ->
# notarize.
#
# Signing (step 5, D73) is credential-driven: with a Developer ID identity in
# your keychain the bundle is signed with the hardened runtime (and optionally
# notarized + stapled); with no identity it falls back to the old ad-hoc sign
# so a plain `bash scripts/build_dmg.sh` still works for local testing. See
# docs/signing.md for how to get an identity and store notary credentials.
#
# This replaces the earlier hand-rolled tarball-shim assembly (D29-D32): that
# approach's bare bash-shim launch was the likely cause of flaky
# NSStatusItem/AppKit behavior under Finder launches. py2app's compiled stub
# executable gives the process proper LaunchServices/AppKit identity, and
# modern py2app still ships a REAL python interpreter in the bundle (not a
# PyInstaller-style freeze) — `sys.executable` inside the running app is a
# real, re-invokable interpreter, so the subprocess executor
# (executor.py/_child.py) keeps working completely unchanged (D33).
set -euo pipefail

# Every failure reports itself. `set -e` aborts with NO message when the failing
# command is quiet — a bare `test -d`, a subshell whose child already printed
# something that looked like success, or a process killed by a signal. That is
# exactly how a CI run of this script died between py2app and the next step with
# no error at all: the only clue was which `==>` heading had not printed yet.
# One trap turns any such exit into a located failure, for this bug and the next.
_build_failed() {
  local status=$?
  echo "" >&2
  echo "FATAL: build_dmg.sh failed at line ${BASH_LINENO[0]:-?} (exit $status)" >&2
  echo "       command: ${BASH_COMMAND}" >&2
  if [[ $status -gt 128 ]]; then
    echo "       exit > 128 means KILLED BY SIGNAL $((status - 128)) — most likely" >&2
    echo "       the OS reclaiming memory, not a bug in the command itself." >&2
  fi
  echo "       disk:" >&2
  df -h "${BUILD_DIR:-$PWD}" >&2 2>/dev/null || true
  exit "$status"
}
trap _build_failed ERR

# Apple's timestamp server (codesign --timestamp) and the notarization-ticket
# CDN (stapler) are network services that drop a connection now and then:
# "The timestamp service is not available", "The network connection was lost"
# (NSURLErrorDomain -1005). Each one killed an otherwise good ~25 min release
# build, most often the Intel DMG at stapler. Retry the call a few times, with
# a growing wait, before letting the failure through. A real failure (a bad
# identity, a rejected ticket) fails identically every time and still aborts,
# located by the trap above, after about two minutes of retries.
apple_retry() {
  local attempt=1 max=5 delay="${FUSED_RENDER_APPLE_RETRY_DELAY:-15}" rc
  until "$@"; do
    rc=$?
    if (( attempt >= max )); then
      echo "    giving up on '$1 ${2:-}' after $attempt attempts (exit $rc)" >&2
      return "$rc"
    fi
    echo "    '$1 ${2:-}' failed (exit $rc); retry $attempt/$((max - 1)) in ${delay}s" >&2
    sleep "$delay"
    attempt=$((attempt + 1))
    delay=$((delay * 2 > 120 ? 120 : delay * 2))
  done
}

# ---------------------------------------------------------------------------
# Config
# ---------------------------------------------------------------------------

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REF="$(PYTHONPATH="$REPO_ROOT" python3 -m fused_render._branch ref)"
SUFFIX="$(PYTHONPATH="$REPO_ROOT" python3 -m fused_render._branch suffix)"
# App identity (fused_render/_flavor.py). `python3 -c`, not `-m`: the package
# __init__ already imports _flavor, so -m would warn about runpy.
APP_BASE="$(PYTHONPATH="$REPO_ROOT" \
  python3 -c "from fused_render import _flavor; print(_flavor.app_name())")"
APP_NAME="${APP_BASE}${SUFFIX}"
# The .app folder, which differs from APP_NAME (the executable and the DMG's
# file-name token): "Fused Render" vs "FusedRender". It holds a space, so
# every path built from it stays quoted.
BUNDLE_BASE="$(PYTHONPATH="$REPO_ROOT" \
  python3 -c "from fused_render import _flavor; print(_flavor.bundle_name())")"
BUNDLE_NAME="${BUNDLE_BASE}${SUFFIX}"

# Single source of truth is fused_render/__init__.py's __version__ (pyproject
# derives it dynamically via [tool.hatch.version], so it has no literal version
# line to grep). Regex the file rather than importing the package — no import
# side effects, and it works before deps are installed.
VERSION="$(python3 -c "
import re
text = open('${REPO_ROOT}/fused_render/__init__.py').read()
print(re.search(r'(?m)^__version__\s*=\s*\"([^\"]+)\"', text).group(1))
")"

# Target CPU: arm64 (Apple Silicon, the default on an Apple Silicon host) or
# x86_64 (Intel). py2app bundles the interpreter it runs under and pip picks
# wheels for the arch that interpreter runs as, so the build cannot
# cross-compile: an x86_64 DMG is built on an Intel host (release.yml's
# build-sign-notarize-release-intel job), or under Rosetta from a shell started
# with `arch -x86_64 /bin/bash` (then `uname -m` and every universal binary it
# launches, the framework python included, run as x86_64). Step 1 checks the
# interpreter really runs as this arch, step 4f-bis that every bundled Mach-O
# carries it. The x86_64 build ships no Apple helper (step 4e): the apple tier
# and every local AI runner are off on Intel Macs (ai/registry.py
# `local_ai_disabled`).
ARCH="${FUSED_RENDER_ARCH:-$(uname -m)}"
case "$ARCH" in
  arm64|x86_64) ;;
  *) echo "FATAL: FUSED_RENDER_ARCH=$ARCH; expected arm64 or x86_64" >&2; exit 1 ;;
esac
if [[ "$(uname -m)" != "$ARCH" ]]; then
  echo "FATAL: building for $ARCH on a $(uname -m) shell. Build on a $ARCH Mac, or for" >&2
  echo "       x86_64 on Apple Silicon run this script from \`arch -x86_64 /bin/bash\`." >&2
  exit 1
fi

BUILD_DIR="$REPO_ROOT/build"
DIST_DIR="$REPO_ROOT/dist"
# Per-arch venv: it is reused across builds, and an arm64 venv's compiled
# wheels would be carried into an x86_64 bundle as-is. arm64 keeps the old
# path so existing local build venvs stay warm.
if [[ "$ARCH" == "arm64" ]]; then
  BUILD_VENV="$BUILD_DIR/py2app-venv"
  ARCH_SUFFIX=""
else
  BUILD_VENV="$BUILD_DIR/py2app-venv-$ARCH"
  # In the DMG name only. The .app inside stays "Fused Render.app", the name
  # the updater swaps in /Applications and the cask installs.
  ARCH_SUFFIX="-$ARCH"
fi
PY2APP_DIST="$BUILD_DIR/py2app-dist"
ICNS_PATH="$BUILD_DIR/${APP_NAME}.icns"
APP_DIR="$PY2APP_DIST/${BUNDLE_NAME}.app"
DMG_PATH="$DIST_DIR/${APP_NAME}-${VERSION}${ARCH_SUFFIX}.dmg"

echo "==> fused-render ${VERSION} [${ARCH}] -> ${BUNDLE_NAME}.app (py2app) -> ${DMG_PATH##*/}"
mkdir -p "$BUILD_DIR" "$DIST_DIR"

# ---------------------------------------------------------------------------
# 1. Pick a FRAMEWORK-build python for the build venv.
#
#    py2app assembles a standalone bundle by copying the interpreter's own
#    Python.framework tree into Contents/Frameworks/ and pointing the app's
#    stub launcher at it; a non-framework build (e.g. python-build-standalone
#    "install_only" releases, or a plain --enable-shared/static Unix build)
#    doesn't have that framework layout for py2app to copy, and standalone
#    (non-"alias") builds on such interpreters are unreliable-to-broken.
#
#    Investigated on this machine:
#      - ~/.local/bin/python3.12 (used by the old pipeline): PYTHONFRAMEWORK
#        is empty -> NOT a framework build. Unusable for py2app standalone.
#      - /usr/bin/python3 (Apple's system python, 3.9): IS a framework build,
#        but 3.9 is below our >=3.10 floor and Apple could remove/relocate it
#        under SIP in future OS updates - not something to build a pipeline
#        around.
#      - Homebrew's `python@3.12` formula: also a genuine framework build
#        (Homebrew compiles CPython with --enable-framework on macOS) at
#        /opt/homebrew/opt/python@3.12/Frameworks/Python.framework/..., no
#        sudo needed, one-command bootstrap. It was THE interpreter here until
#        the apple tier (D700) moved the build to a macOS 26 runner, and it is
#        still the dev fallback below — but it cannot be what a RELEASE ships,
#        for the reason in the next point.
#      - A python.org-style framework build at
#        /Library/Frameworks/Python.framework/Versions/3.12: the same layout,
#        compiled against an OLD deployment target on purpose (the pkg runs on
#        every macOS it supports, whatever built it) and with its own libexpat
#        and OpenSSL rather than the build host's /usr/lib. This is what a
#        release build uses, and `actions/setup-python` installs exactly this
#        on a macOS arm64 runner (its 3.12 is a pkg-derived framework, not a
#        toolcache tarball), so CI needs no extra step to have it.
#
#    WHY the release build refuses Homebrew's python: Homebrew ships PREBUILT
#    PER-OS BOTTLES, and a bottle poured on a newer macOS links that OS's
#    system libraries. v0.4.49-v0.4.51 were built on macos-15 and shipped a
#    pyexpat.so referencing XML_SetReparseDeferralEnabled, which macOS 14's
#    /usr/lib/libexpat.1.dylib does not export, so the app died at launch on
#    macOS 14 with py2app's generic "Launch error" (D468). The fix then was to
#    pin the runner to macos-14; the apple helper (step 4e) needs the macOS 26
#    SDK, so the runner is now macos-26 and the interpreter is the part that
#    has to carry an old floor instead. Measured on a Tahoe Homebrew python@3.12:
#    `otool -l pyexpat.so` says `minos 26.0`. MACOSX_DEPLOYMENT_TARGET does NOT
#    help — it governs code WE compile, never a bottle we copy. Step 4f below
#    checks the assembled bundle for this whatever interpreter was chosen.
#
#    Resolution order: FUSED_RENDER_FRAMEWORK_PYTHON (explicit), then the
#    /Library/Frameworks install, then Homebrew (installed on demand). Homebrew
#    is FATAL when a Developer ID identity is configured, i.e. for a release.
# ---------------------------------------------------------------------------

PORTABLE_FRAMEWORK_PYTHON="/Library/Frameworks/Python.framework/Versions/3.12/bin/python3.12"
FRAMEWORK_FORMULA="python@3.12"
# Homebrew's prefix is per arch: /opt/homebrew on Apple Silicon, /usr/local on Intel.
if [[ "$ARCH" == "arm64" ]]; then HOMEBREW_PREFIX_GUESS="/opt/homebrew"; else HOMEBREW_PREFIX_GUESS="/usr/local"; fi
HOMEBREW_FRAMEWORK_PYTHON="${HOMEBREW_PREFIX_GUESS}/opt/${FRAMEWORK_FORMULA}/bin/python3.12"

if [[ -n "${FUSED_RENDER_FRAMEWORK_PYTHON:-}" ]]; then
  FRAMEWORK_PYTHON="$FUSED_RENDER_FRAMEWORK_PYTHON"
  if [[ ! -x "$FRAMEWORK_PYTHON" ]]; then
    echo "FATAL: FUSED_RENDER_FRAMEWORK_PYTHON=$FRAMEWORK_PYTHON is not executable" >&2
    exit 1
  fi
elif [[ -x "$PORTABLE_FRAMEWORK_PYTHON" ]]; then
  FRAMEWORK_PYTHON="$PORTABLE_FRAMEWORK_PYTHON"
else
  if [[ -n "${FUSED_RENDER_CODESIGN_IDENTITY:-}" ]]; then
    echo "FATAL: a release build needs a python.org-style framework python at" >&2
    echo "       $PORTABLE_FRAMEWORK_PYTHON (or FUSED_RENDER_FRAMEWORK_PYTHON pointing at one);" >&2
    echo "       Homebrew's python@3.12 is a per-OS bottle and ships this host's minos (D468)." >&2
    exit 1
  fi
  if [[ ! -x "$HOMEBREW_FRAMEWORK_PYTHON" ]]; then
    echo "==> $FRAMEWORK_FORMULA not found, installing via Homebrew (no sudo needed)"
    brew install "$FRAMEWORK_FORMULA"
  fi
  FRAMEWORK_PYTHON="$HOMEBREW_FRAMEWORK_PYTHON"
  echo "WARNING: using Homebrew's $FRAMEWORK_FORMULA; the bundle will only launch on macOS $(sw_vers -productVersion | cut -d. -f1)+ (dev build only)" >&2
fi
# Resolve a toolcache symlink (setup-python's) to the framework it points into,
# so py2app copies the real Python.framework tree rather than a link farm.
FRAMEWORK_PYTHON="$("$FRAMEWORK_PYTHON" -c "import os, sys; print(os.path.realpath(sys.executable))")"

FRAMEWORK_TAG="$("$FRAMEWORK_PYTHON" -c "import sysconfig; print(sysconfig.get_config_var('PYTHONFRAMEWORK') or '')")"
if [[ -z "$FRAMEWORK_TAG" ]]; then
  echo "FATAL: $FRAMEWORK_PYTHON is not a framework build (PYTHONFRAMEWORK is empty)." >&2
  echo "       py2app needs a framework python to produce a standalone .app; see the comment above this check." >&2
  exit 1
fi
echo "==> using framework python: $FRAMEWORK_PYTHON (PYTHONFRAMEWORK=$FRAMEWORK_TAG, $("$FRAMEWORK_PYTHON" -c 'import platform, sysconfig; print(platform.python_version(), "deployment target", sysconfig.get_config_var("MACOSX_DEPLOYMENT_TARGET"))'))"
# The arch the interpreter RUNS as is the arch of every wheel pip picks below,
# so this is the check that makes FUSED_RENDER_ARCH true rather than a label.
# A universal2 python.org framework passes for both; an arm64-only one fails x86_64.
FRAMEWORK_ARCH="$("$FRAMEWORK_PYTHON" -c 'import platform; print(platform.machine())')"
if [[ "$FRAMEWORK_ARCH" != "$ARCH" ]]; then
  echo "FATAL: $FRAMEWORK_PYTHON runs as $FRAMEWORK_ARCH, not $ARCH (lipo: $(lipo -archs "$FRAMEWORK_PYTHON" 2>/dev/null || echo '?'))." >&2
  echo "       A universal2 python.org framework runs as whatever the shell runs as." >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# 2. Build the wheel (dist/*.whl), then a venv: that wheel[bundled,app,fused]
#    + py2app + dmgbuild.
#
#    The wheel is built ONCE here and reused for both installs below, rather
#    than each `pip install "${REPO_ROOT}[...]"` re-triggering
#    scripts/hatch_build.py's `npm install && npm run build` frontend step
#    from source. Installing an already-built .whl is a plain unpack — no
#    build hook runs — so this also gives the release pipeline a real
#    dist/*.whl artifact to upload/attach, instead of one pip builds
#    internally and discards after install.
# ---------------------------------------------------------------------------

export FUSED_RENDER_BRANCH="$REF"

if [[ ! -x "$BUILD_VENV/bin/python" ]]; then
  echo "==> creating build venv"
  "$FRAMEWORK_PYTHON" -m venv "$BUILD_VENV"
fi
"$BUILD_VENV/bin/pip" install --quiet --upgrade pip

# `-c $LOCK_CONSTRAINTS`: every distribution the app ships, py2app and dmgbuild
# included, is the version in uv.lock, the one CI tested, not whatever PyPI
# published since; the wheel's own metadata carries only ranges (on 2026-12-04
# opentelemetry-api 1.46 made a fresh install serve nothing). --locked refuses
# a lock that no longer matches pyproject.toml rather than building from stale
# pins. A constraint never adds a package. The build venv is reused across
# builds (warm), and the same constraints move it when the lock changes.
if ! command -v uv >/dev/null 2>&1; then
  echo "FATAL: uv not found on PATH; it exports uv.lock's pins for this install" >&2
  echo "       (and is bundled in step 4d-bis). Install uv and re-run." >&2
  exit 1
fi
LOCK_CONSTRAINTS="$BUILD_DIR/locked-constraints.txt"
(cd "$REPO_ROOT" && uv export --locked --no-hashes --all-extras --all-groups --no-emit-project --quiet -o "$LOCK_CONSTRAINTS")

echo "==> building wheel"
# Build via the venv's pip/python, not host python3 -m pip: on Homebrew python
# (and most other PEP 668 "externally managed" installs) a bare host-level
# `pip install` refuses to run, which would break the documented plain
# `bash scripts/build_dmg.sh` local path. A venv is always installable into.
# Clear stale dist/*.whl first so the glob below can't pick up a leftover
# wheel from an earlier version/run and resolve to more than one path.
rm -f "$DIST_DIR"/*.whl
"$BUILD_VENV/bin/pip" install --quiet -c "$LOCK_CONSTRAINTS" build
"$BUILD_VENV/bin/python" -m build --quiet --wheel --outdir "$DIST_DIR" "$REPO_ROOT"
WHEEL_PATH="$(ls "$DIST_DIR"/*.whl)"

echo "==> installing ${WHEEL_PATH##*/} [bundled,app,fused] + py2app + dmgbuild into the build venv"
# The `fused` engine/deploy CLI is baked into the bundle (SPEC §19 DP-3): the
# .app has no pip and no console scripts, so the Deploy surface runs the package
# in-interpreter via fused_render/_fused_cli.py under the bundled python.
# It now arrives through [bundled] — that is what setup_py2app.py's force-list
# DERIVES from, so [bundled] is what decides whether the DMG carries it (and
# tests/test_bundle_contents.py fails if it would not). Naming [fused] here as
# well is redundant, and kept deliberately: the extras list should still say out
# loud that this build wants the engine.
"$BUILD_VENV/bin/pip" install --quiet -c "$LOCK_CONSTRAINTS" "${WHEEL_PATH}[bundled,app,fused]" py2app dmgbuild
# Force a fresh reinstall of fused-render itself every run so the branch ref
# baked into $WHEEL_PATH is picked up. The build venv is reused across builds,
# so pip would otherwise treat an unchanged version as already-satisfied and
# keep a stale _baked_branch.py from a previous ref/wheel.
"$BUILD_VENV/bin/pip" install --quiet --force-reinstall --no-deps --no-cache-dir "${WHEEL_PATH}"

# Bundle numpy's macosx_11_0_arm64 (OpenBLAS) wheel, not the host-tagged 14.0
# (Accelerate) one pip picks on this runner, so the bundle's minos stays 13.0
# (D1325). Same version as installed above; --only-binary makes a miss fatal.
# x86_64 has the same split (macosx_10_13_x86_64 OpenBLAS vs 14_0 Accelerate),
# so the same tag cap picks the old one there.
NUMPY_VER="$("$BUILD_VENV/bin/pip" show numpy | awk '/^Version:/{print $2}')"
NUMPY_WHEELS="$BUILD_DIR/numpy-macos11-wheel"
rm -rf "$NUMPY_WHEELS"
"$BUILD_VENV/bin/pip" download --quiet --only-binary=:all: --no-deps \
    --platform "macosx_13_0_${ARCH}" --implementation cp \
    --python-version "$("$BUILD_VENV/bin/python" -c 'import sys; print("%d.%d" % sys.version_info[:2])')" \
    --dest "$NUMPY_WHEELS" "numpy==${NUMPY_VER}" \
  || { echo "FATAL: no numpy==${NUMPY_VER} wheel for macOS 13 ${ARCH}" >&2; exit 1; }
"$BUILD_VENV/bin/pip" install --quiet --force-reinstall --no-deps --no-cache-dir "$NUMPY_WHEELS"/numpy-*.whl

# ---------------------------------------------------------------------------
# 2a-bis. Reconcile the force-list against what [bundled] actually installed.
#
# tests/test_bundle_contents.py answers "will the .app contain distribution X?"
# by asking setup_py2app.py's derivation and then checking X is reachable in the
# environment. Every one of its per-distribution checks SKIPS when X is not
# installed where pytest runs — which is why it is nearly toothless in the
# ordinary CI job, whose `pip install -e ".[dev]"` carries none of [bundled].
#
# This build venv is the one place in the whole pipeline where [bundled] is
# genuinely installed, so this is where those skips turn into assertions. Run it
# HERE — right after the install, before py2app spends minutes copying — so a
# distribution that would be silently absent from the bundle fails the build
# rather than shipping. This costs one pytest install; the [bundled] install it
# needs has already happened. It makes the check load-bearing on every path that
# builds a DMG (test.yml, release.yml, and a plain local `bash
# scripts/build_dmg.sh`) instead of only where someone remembered to wire it.
#
# FUSED_RENDER_REQUIRE_BUNDLED=1 makes the test's own per-distribution "not
# installed here, nothing to say" skips into failures, so this cannot degrade
# into a green no-op if the install above ever stops carrying [bundled].
# `-o addopts=` clears the repo's `-n auto`, so this needs pytest but not xdist.
echo "==> reconciling the bundle force-list against the installed [bundled]"
# --no-deps, and it is load-bearing: this venv IS the payload. py2app runs under
# it and copies modules out of its site-packages, and its purelib is cp -R'd
# straight into the .app below. Left to resolve, pip picks pluggy/packaging/
# iniconfig/pygments for PYTEST's constraints — pluggy is in setup_py2app.py's
# explicit force list and packaging reaches the bundle through the derivation
# closure — so a version the DMG ships changes on a pip warning nobody reads.
# `iniconfig` and `pygments` are named because pytest needs them and nothing
# else here pulls them in (pygments used to arrive transitively through the
# wheel's [bundled] deps; the lean wheel in #1320 dropped that path); pluggy
# and packaging arrive with the wheel's own resolution above.
"$BUILD_VENV/bin/pip" install --quiet --no-deps -c "$LOCK_CONSTRAINTS" pytest iniconfig pygments
# Which means a missing pytest dependency now fails as an ImportError instead of
# being quietly installed over the payload's pin. Said out loud, with the fix, so
# it cannot read as a broken reconciliation step.
if ! "$BUILD_VENV/bin/python" -c 'import pytest' >/dev/null 2>&1; then
  echo "FATAL: pytest does not import in the build venv." >&2
  echo "       It is installed --no-deps on purpose (this venv is the shipped" >&2
  echo "       payload), so something pytest needs is not among the wheel's own" >&2
  echo "       dependencies any more. Add it to the --no-deps install above." >&2
  "$BUILD_VENV/bin/python" -c 'import pytest' >&2 || true
  exit 1
fi
FUSED_RENDER_REQUIRE_BUNDLED=1 \
  "$BUILD_VENV/bin/python" -m pytest -q -o addopts= \
  "$REPO_ROOT/tests/test_bundle_contents.py"

# ---------------------------------------------------------------------------
# 3. App icon, at the sizes iconutil wants: a fresh, high-res render of the
#    same four-pointed sparkle used for the menu-bar glyph
#    (fused_render/assets/menubar-template.png, 36px, template/monochrome) on
#    a rounded dark card. Build artifact only - never committed (BUILD_DIR is
#    gitignored).
# ---------------------------------------------------------------------------

echo "==> generating app icon"
ICONSET_DIR="$BUILD_DIR/${APP_NAME}.iconset"
rm -rf "$ICONSET_DIR" "$ICNS_PATH"
mkdir -p "$ICONSET_DIR"

"$BUILD_VENV/bin/python" - "$ICONSET_DIR" <<'PYEOF'
import math
import sys
from PIL import Image, ImageDraw

iconset_dir = sys.argv[1]
SUPERSAMPLE = 4
CANVAS = 1024 * SUPERSAMPLE

# Dark rounded card, matching the shell's dark theme (--bg-alt).
bg = Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 0))
draw = ImageDraw.Draw(bg)
margin = CANVAS * 0.06
radius = CANVAS * 0.22
draw.rounded_rectangle(
    [margin, margin, CANVAS - margin, CANVAS - margin],
    radius=radius,
    fill=(27, 29, 33, 255),  # --bg-alt
)

# Four-pointed sparkle: 4 outer tips (N/E/S/W) joined by quadratic-Bezier
# concave arcs whose control point sits close to the center, echoing the
# menu-bar template glyph's shape at icon resolution.
cx = cy = CANVAS / 2
outer_r = CANVAS * 0.34
waist_r = CANVAS * 0.09
tips = [(-90, outer_r), (0, outer_r), (90, outer_r), (180, outer_r)]
waists = [(-45, waist_r), (45, waist_r), (135, waist_r), (-135, waist_r)]


def point(angle_deg, r):
    a = math.radians(angle_deg)
    return (cx + r * math.cos(a), cy + r * math.sin(a))


poly = []
for i in range(4):
    tip = point(*tips[i])
    nxt = point(*tips[(i + 1) % 4])
    ctrl = point(*waists[i])
    poly.append(tip)
    for t in [x / 12 for x in range(1, 12)]:
        x = (1 - t) ** 2 * tip[0] + 2 * (1 - t) * t * ctrl[0] + t**2 * nxt[0]
        y = (1 - t) ** 2 * tip[1] + 2 * (1 - t) * t * ctrl[1] + t**2 * nxt[1]
        poly.append((x, y))

draw.polygon(poly, fill=(229, 255, 68, 255))  # Fused yellow #E5FF44

sizes = [16, 32, 128, 256, 512]
for size in sizes:
    img = bg.resize((size, size), Image.LANCZOS)
    img.save(f"{iconset_dir}/icon_{size}x{size}.png")
    img2x = bg.resize((size * 2, size * 2), Image.LANCZOS)
    img2x.save(f"{iconset_dir}/icon_{size}x{size}@2x.png")
PYEOF

iconutil -c icns "$ICONSET_DIR" -o "$ICNS_PATH"
test -f "$ICNS_PATH"

# ---------------------------------------------------------------------------
# 4. Run py2app
# ---------------------------------------------------------------------------

echo "==> running py2app"
rm -rf "$PY2APP_DIST" "$BUILD_DIR/py2app-build"
# Run from BUILD_DIR, not REPO_ROOT: setuptools auto-discovers a
# pyproject.toml in the current working directory and tries to merge its
# [project] metadata into this ad-hoc setup() call, which errors ("install_
# requires is no longer supported") against our real PEP 621 project file.
# setup_py2app.py resolves REPO_ROOT itself, so cwd doesn't affect what gets
# built - it just needs to not be a directory with its own pyproject.toml.
# `|| PY2APP_STATUS=$?` rather than letting `set -e` abort inside the subshell:
# py2app's last output is its own codesign success, so an abort here reads as
# "the build stopped for no reason" — which is precisely what it did in CI.
PY2APP_STATUS=0
(
  cd "$BUILD_DIR"
  FUSED_RENDER_ICNS="$ICNS_PATH" "$BUILD_VENV/bin/python" "$REPO_ROOT/scripts/setup_py2app.py" py2app \
    --dist-dir "$PY2APP_DIST" \
    --bdist-base "$BUILD_DIR/py2app-build"
) || PY2APP_STATUS=$?

if [[ $PY2APP_STATUS -ne 0 ]]; then
  echo "FATAL: py2app exited $PY2APP_STATUS" >&2
  if [[ $PY2APP_STATUS -gt 128 ]]; then
    echo "       (killed by signal $((PY2APP_STATUS - 128)) — py2app can print a" >&2
    echo "        successful-looking codesign line and then be killed; check memory" >&2
    echo "        and disk below rather than reading the last line as success)" >&2
  fi
  df -h "$BUILD_DIR" >&2 2>/dev/null || true
  exit "$PY2APP_STATUS"
fi
echo "==> py2app finished (exit 0)"
df -h "$BUILD_DIR" | tail -1

if [[ ! -d "$APP_DIR" ]]; then
  echo "FATAL: py2app reported success but $APP_DIR does not exist." >&2
  echo "       py2app-dist contains:" >&2
  ls -la "$PY2APP_DIST" >&2 2>/dev/null || echo "       (no $PY2APP_DIST at all)" >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# 4a. Prune dead weight from the bundle (D116). py2app's `packages` option
#     (setup_py2app.py) whole-copies each package, which drags along package
#     test suites (~100 MB: numpy/pandas/pyarrow/... ship `tests`
#     directories full of fixtures), stale `__pycache__` trees (~160 MB —
#     the .pyc files double every .py, and the bundle recompiles on first
#     run anyway), and the copied Python.framework's developer-only stdlib
#     corners (test suite, idlelib, ensurepip, lib2to3, tkinter — the GUI is
#     rumps/pyobjc, nothing imports tkinter) plus C headers. None of this is
#     importable by the app or by user scripts in any supported path; grep
#     of fused_render confirms nothing imports from a `tests` package.
#
#     MUST run before the smoke tests below (they validate the PRUNED
#     bundle) and before codesign (step 5 — deleting files after signing
#     would break the bundle seal).
# ---------------------------------------------------------------------------

echo "==> pruning bundle dead weight"
PRUNE_PYLIB="$APP_DIR/Contents/Resources/lib/python3.12"
PRUNE_FRAMEWORK="$APP_DIR/Contents/Frameworks/Python.framework"

# Package test suites: only directories literally named `tests` or `test`.
find "$PRUNE_PYLIB" -type d \( -name tests -o -name test \) -prune \
  -exec rm -rf {} +
# Stale bytecode caches (regenerated lazily at runtime in the user's
# __pycache__-less bundle are simply skipped — python falls back to source).
find "$APP_DIR/Contents/Resources/lib" -type d -name __pycache__ -prune \
  -exec rm -rf {} +
# Installer/dev tooling the app never runs: no pip in the bundle by design
# (SPEC §19 DP-3 — the Deploy surface uses the baked-in CLI, not pip).
#
# `_distutils_hack` + `distutils-precedence.pth` are setuptools' distutils shim,
# installed as top-level names BESIDE the `setuptools/` package rather than
# inside it — so deleting setuptools alone left an orphaned hack with nothing
# behind it, and that orphan was not inert. Any python started with this bundle
# on its path (uv's build-isolation interpreters, before D266 taught
# `_env_install_worker` to scrub PYTHONHOME) imported the app's frozen copy in
# place of the one shipped with the setuptools actually doing the build, and
# every source build died on `No module named 'jaraco.text'`. The env scrub is
# the fix; this is the other half — a shim for a package that is not here has no
# reason to ship.
rm -rf "$PRUNE_PYLIB/pip" "$PRUNE_PYLIB/setuptools" "$PRUNE_PYLIB/wheel" \
       "$PRUNE_PYLIB/pkg_resources" "$PRUNE_PYLIB/PyObjCTest" \
       "$PRUNE_PYLIB/_distutils_hack" "$PRUNE_PYLIB/distutils-precedence.pth"
# The prune above was only half the fix. py2app's frozen python312.zip carries
# its own copies of `_distutils_hack`, setuptools' vendored tree and
# `jaraco/__init__`, and that zip is on the base sys.path of every venv the app
# builds, AHEAD of site-packages (via 4a-ter's Contents/lib symlink). Shipped
# in 0.6.22: every source build died on `No module named 'jaraco.text'` (PR
# #1499 only worked around it for mlx-embed). Dropping jaraco's __init__ makes
# it a namespace package, so a venv's jaraco.text merges in while the zip's
# jaraco.classes/context/functools still serve keyring.
STDLIB_ZIP="$APP_DIR/Contents/Resources/lib/python312.zip"
if [[ ! -f "$STDLIB_ZIP" ]]; then
  echo "FATAL: $STDLIB_ZIP is missing — py2app's bundle layout changed, so the" >&2
  echo "       frozen-stdlib prune (setuptools shim, jaraco init) has nothing to" >&2
  echo "       act on and source builds would break again." >&2
  exit 1
fi
"$BUILD_VENV/bin/python" "$REPO_ROOT/scripts/_prune_stdlib_zip.py" "$STDLIB_ZIP"
# The copied Python.framework: stdlib test suite + developer-only modules +
# C headers. The app's own stdlib lives here (Resources/lib holds packages),
# so prune surgically, never wholesale.
FW_LIB="$PRUNE_FRAMEWORK/Versions/3.12/lib/python3.12"
rm -rf "$FW_LIB/test" "$FW_LIB/idlelib" "$FW_LIB/ensurepip" \
       "$FW_LIB/lib2to3" "$FW_LIB/tkinter" \
       "$FW_LIB/site-packages/pip" "$FW_LIB/site-packages/setuptools" \
       "$FW_LIB/site-packages/wheel" \
       "$FW_LIB/site-packages/_distutils_hack" \
       "$FW_LIB/site-packages/distutils-precedence.pth"
rm -rf "$PRUNE_FRAMEWORK/Versions/3.12/include" \
       "$PRUNE_FRAMEWORK/Versions/3.12/Headers" \
       "$PRUNE_FRAMEWORK/Versions/3.12/share" \
       "$PRUNE_FRAMEWORK/Headers"
find "$PRUNE_FRAMEWORK" -type d -name __pycache__ -prune -exec rm -rf {} +

# Strip debug + local symbols from every bundled native library (D118).
# Wheels ship unstripped dylibs (pxr's libusd_ms alone carries ~96k symbols);
# -S drops debug info, -x drops local symbols, globals stay so dlopen/linking
# is untouched. Per-file `|| true`: find matches by extension, and a stray
# non-Mach-O .so (text stub, universal file strip dislikes) must not fail the
# build. MUST run before codesign (step 5) — stripping re-writes the file and
# would invalidate an existing signature.
echo "==> stripping debug symbols from bundled dylibs"
find "$APP_DIR" -type f \( -name '*.so' -o -name '*.dylib' \) \
  -exec sh -c 'for f do strip -S -x "$f" 2>/dev/null || true; done' _ {} +
echo "    pruned; app now $(du -sh "$APP_DIR" | cut -f1)"

# ---------------------------------------------------------------------------
# 4a-ter. Make the bundled interpreter SELF-LOCATING: Contents/lib -> Resources/lib.
#
#     py2app puts the runtime (stdlib zip + `lib/python3.12/` with the packages
#     and `config-3.12-darwin`) under `Contents/Resources/lib`, but the
#     interpreter itself at `Contents/MacOS/python`. CPython's landmark search
#     for `sys.prefix` walks up from the executable looking for
#     `<prefix>/lib/python3.12/...` — i.e. it checks `Contents/lib/python3.12`,
#     which does not exist — misses, and falls back to the prefix compiled into
#     the binary at build time: the BUILD MACHINE's Homebrew framework
#     (`/opt/homebrew/opt/python@3.12/...`), a path no user has. Measured on an
#     installed DMG, with the env stripped: `sys.prefix` was exactly that
#     Homebrew path. One relative symlink makes the landmark resolve inside the
#     .app and the interpreter fully self-locating with NO environment variables
#     at all (verified: `sys.prefix` = `<App>/Contents`, and `import
#     fused_render, duckdb, rasterio` all work).
#
#     The app itself worked WITHOUT this, because py2app's launcher stub exports
#     `PYTHONHOME=.../Contents/Resources` for the app process. What did not work
#     is everything downstream of that: `fused`'s `python_compute` STRIPS
#     PYTHONHOME/PYTHONPATH/VIRTUAL_ENV/PYTHONSTARTUP from its children, so a
#     `uv venv --python Contents/MacOS/python` (which is how the install loader
#     builds a venv for a PEP 723 header — SPEC PY-18, D176) recorded that
#     nonexistent Homebrew prefix as its base, and every child of that venv died
#     with `ModuleNotFoundError: No module named 'pandas'` / an encodings failure.
#     DMG users hit permanent "python execution" failures for exactly the pages
#     whose .py carries a header, with switching the engine pref to `local` as
#     the only workaround. So this symlink is what makes PEP 723 venvs built from
#     the bundled interpreter usable at all; it is not a tidiness fix.
#
#     Zero runtime cost: no probe, no wrapper, no extra subprocess — the symlink
#     is resolved by the interpreter's own startup path search.
#
#     Placement, exactly as it stands: AFTER the pruning in 4a, and BEFORE the
#     smoke tests and the codesign sweep (step 5) so the link is sealed into the
#     signature rather than added to a signed bundle. Note that package staging
#     (4a-bis) still runs AFTER this step despite coming later in the numbering —
#     that is fine and is the whole reason to be precise here: every one of those
#     steps writes INSIDE `Contents/Resources/lib/python3.12`, and this link lives
#     one level up at `Contents/lib`, so none of them can clobber it whichever
#     order they run in. What would break the link is a step that replaced
#     `Contents/Resources/lib` itself or wrote its own `Contents/lib`; there is no
#     such step today, and a future one must run before this line.
#     Both sweeps that enumerate files by magic bytes — the Mach-O-as-.py sanity
#     check and the signing loop — use `find <dir> -type f`, and `find` does not
#     follow symlinks without `-L`, so the link is neither signed as nested code
#     nor traversed a second time. Verified against a copy of an installed
#     bundle: adding the link and re-running `codesign --force --deep -s -` +
#     `codesign --verify --strict` gives "valid on disk / satisfies its
#     Designated Requirement", i.e. the bundle seal is happy with it (Apple's
#     bundle format seals symlinks through the resource rules).
#
#     RELATIVE (`Resources/lib`, not an absolute path): the .app is copied to
#     /Applications, mounted from a DMG, and run from a temp dir by CI. An
#     absolute link would point at whatever machine built it.
# ---------------------------------------------------------------------------

echo "==> making the bundled interpreter self-locating (Contents/lib -> Resources/lib)"
if [[ ! -d "$APP_DIR/Contents/Resources/lib" ]]; then
  echo "FATAL: $APP_DIR/Contents/Resources/lib does not exist — py2app's layout" >&2
  echo "       changed, so the landmark this symlink creates would point at" >&2
  echo "       nothing and the bundled interpreter could not self-locate." >&2
  exit 1
fi
# -f: py2app rebuilds into a fresh dist dir, but a re-run over an existing tree
# must not fail on (or nest inside) a link that is already there.
ln -sfn "Resources/lib" "$APP_DIR/Contents/lib"

# ---------------------------------------------------------------------------
# 4b. Bundle sanity checks.
#     a) No Mach-O binary masquerading as a .py: py2app's `packages` option
#        mis-copies a bare C-extension module (e.g. _duckdb) to
#        lib/python3.12/<name>.py, which shadows the real lib-dynload .so
#        and breaks the import with a null-byte SyntaxError.
#     b) `import duckdb` actually works through the app's own worker
#        (_child.py) — the exact path user UDFs take at runtime.
# ---------------------------------------------------------------------------

echo "==> bundle sanity: Mach-O-as-.py check"
APP_PYLIB="$APP_DIR/Contents/Resources/lib/python3.12"

# ---------------------------------------------------------------------------
# 4a-bis. Stage the packages py2app cannot carry (setup_py2app.STAGED_PACKAGES).
#     Today the list is empty. An entry would be a PEP 420 namespace package,
#     which py2app's package bootstrap cannot resolve (and naming its
#     subpackages dotted FAILS THE BUILD - collect_packagedirs() in
#     build_app.py maps get_bootstrap() over every `packages` entry). Such a
#     package is copied straight in, the same explicit staging that uv gets
#     below. The list is read from setup_py2app.py so there is exactly one
#     declaration of it.
# ---------------------------------------------------------------------------

STAGED_PACKAGES="$("$BUILD_VENV/bin/python" "$REPO_ROOT/scripts/_staged_packages.py")"
if [[ -n "$STAGED_PACKAGES" ]]; then
  BUILD_SITE="$("$BUILD_VENV/bin/python" -c 'import sysconfig; print(sysconfig.get_paths()["purelib"])')"
  for pkg in $STAGED_PACKAGES; do
    SRC="$BUILD_SITE/$pkg"
    if [[ ! -d "$SRC" ]]; then
      echo "FATAL: staged package '$pkg' not found at $SRC" >&2
      exit 1
    fi
    echo "==> staging package $pkg into the bundle"
    rm -rf "$APP_PYLIB/$pkg"
    cp -R "$SRC" "$APP_PYLIB/$pkg"
    find "$APP_PYLIB/$pkg" -type d -name __pycache__ -prune -exec rm -rf {} + 2>/dev/null || true
  done
fi

# find -exec ... {} + (not `xargs -I{}`, which aborts with "command line
# cannot be assembled, too long" over a large file set - see the signing loop
# below) enumerates >1M .py files whose first 4 bytes are a Mach-O magic.
BAD_PY=""
while IFS= read -r -d '' f; do
  BAD_PY+="$f"$'\n'
done < <(
  find "$APP_PYLIB" -name '*.py' -size +1M -exec sh -c '
    for f do
      case "$(head -c4 "$f" | xxd -p)" in
        cffaedfe|cafebabe|feedfacf) printf "%s\0" "$f" ;;
      esac
    done
  ' _ {} +
)
if [[ -n "$BAD_PY" ]]; then
  echo "FATAL: Mach-O binary shipped as .py (would shadow the real extension):" >&2
  echo "$BAD_PY" >&2
  exit 1
fi

echo "==> bundle sanity: duckdb import smoke test via _child.py"
SMOKE_DIR="$BUILD_DIR/smoke"
rm -rf "$SMOKE_DIR"
mkdir -p "$SMOKE_DIR"
cat > "$SMOKE_DIR/duckdb_smoke.py" <<'PYEOF'
def main() -> dict:
    import duckdb
    con = duckdb.connect()
    return {
        "duckdb_version": duckdb.__version__,
        "answer": con.execute("SELECT 42").fetchone()[0],
    }
PYEOF
# `|| true` so `set -e` does not
# abort on the assignment and take the diagnostic with it.
# `pipefail` makes it doubly necessary here: the upstream `echo` counts too.
SMOKE_OUT="$(echo "{\"path\":\"$SMOKE_DIR/duckdb_smoke.py\",\"params\":{}}" | \
  env PYTHONHOME="$APP_DIR/Contents/Resources" \
  "$APP_DIR/Contents/MacOS/python" \
  "$APP_PYLIB/fused_render/_child.py" 2>&1 || true)"
if ! echo "$SMOKE_OUT" | grep -Eq '"ok": ?true'; then
  echo "FATAL: duckdb smoke test failed through _child.py:" >&2
  echo "$SMOKE_OUT" >&2
  exit 1
fi
echo "    $SMOKE_OUT"
rm -rf "$SMOKE_DIR"

# ---------------------------------------------------------------------------
# 4b-bis. The regression guard for 4a-ter: the bundled interpreter must locate
#     its own runtime with NO environment help.
#
#     Every other smoke above runs the bundled python WITH
#     `PYTHONHOME=Contents/Resources` — which is exactly why this bug shipped
#     invisibly. With PYTHONHOME set, a bundle whose landmark search resolves to
#     the build machine's Homebrew prefix passes every one of them. So this check
#     strips the four variables `python_compute` strips from its children
#     (PYTHONHOME/PYTHONPATH/VIRTUAL_ENV — PYTHONSTARTUP only affects interactive
#     sessions, so `-c` cannot see it) and asserts the two things that actually
#     matter:
#       a) `sys.prefix` is INSIDE this .app, not on some absolute path belonging
#          to the machine that built it. Compared against $APP_DIR by prefix,
#          because the build tree's path is not the install path;
#       b) the app's own package plus one heavy native package (duckdb, the same
#          one the _child.py smoke above uses) actually import — a prefix that
#          merely looks right is not proof that the runtime under it is complete.
#
#     A failure here is FATAL, not a warning: without this property, PEP 723
#     script venvs built from `Contents/MacOS/python` are unusable on every
#     user's machine (see 4a-ter), and the symptom — "python execution failed"
#     only for pages whose .py has a header — is nowhere near the cause.
# ---------------------------------------------------------------------------

echo "==> bundle sanity: interpreter self-locates with PYTHONHOME stripped"
# `|| true` inside the substitution for the same reason as the smokes above:
# `set -euo pipefail` would abort on the ASSIGNMENT — the very case this exists
# for — and take the diagnostic with it. The grep IS the check.
SELFLOC_OUT="$(env -u PYTHONHOME -u PYTHONPATH -u VIRTUAL_ENV \
  "$APP_DIR/Contents/MacOS/python" -c '
import sys
import fused_render, duckdb
print("prefix", sys.prefix)
print("selflocating OK", fused_render.__version__, duckdb.__version__)
' 2>&1 || true)"
if ! echo "$SELFLOC_OUT" | grep -q "^selflocating OK"; then
  echo "FATAL: the bundled interpreter cannot run without PYTHONHOME:" >&2
  echo "$SELFLOC_OUT" >&2
  echo "       (is Contents/lib -> Resources/lib missing? see step 4a-ter)" >&2
  exit 1
fi
SELFLOC_PREFIX="$(echo "$SELFLOC_OUT" | sed -n 's/^prefix //p')"
if [[ "$SELFLOC_PREFIX" != "$APP_DIR"* ]]; then
  echo "FATAL: the bundled interpreter's sys.prefix is OUTSIDE the app:" >&2
  echo "       $SELFLOC_PREFIX" >&2
  echo "       (that is the BUILD MACHINE's python — it does not exist on a" >&2
  echo "        user's disk, so every PEP 723 script venv built from this" >&2
  echo "        interpreter would be dead on arrival. See step 4a-ter.)" >&2
  exit 1
fi
echo "    $(echo "$SELFLOC_OUT" | tail -1) (prefix $SELFLOC_PREFIX)"

# ---------------------------------------------------------------------------
# 4b-ter. The bundle must carry the WHOLE standard library — and a venv built
#     on the bundled interpreter must inherit it.
#
#     py2app freezes the stdlib IT TRACED from app_entry.py, which is a subset
#     chosen by whatever fused_render happens to import. That subset is not the
#     app's business alone: `Contents/MacOS/python` is the BASE INTERPRETER of
#     every environment the app builds (PY-18), so a stdlib module missing here
#     is missing from every project venv, every runner venv, and from every
#     third-party package inside them.
#
#     It shipped. `filecmp` was absent, `transformers/dynamic_module_utils.py`
#     imports it, and loading an MLX model on a DMG failed with `Could not
#     import module 'AutoTokenizer'` — transformers' lazy-import machinery
#     re-raising a ModuleNotFoundError as a sentence about the model. Nothing
#     about the install was wrong and nothing about the model was wrong, so no
#     amount of rebuilding the environment could have fixed it.
#
#     Two checks, because they fail independently:
#       a) the bundled interpreter imports every stdlib module setup_py2app.py
#          says it ships (STDLIB_PACKAGES + STDLIB_INCLUDES). That list is what
#          the build was told to carry, so a hole here is py2app dropping
#          something it was asked for.
#       b) a real venv on that interpreter does the same. That is the path that
#          actually broke, it is one `python -m venv` away, and it is the only
#          version of this check a user's failure would recognise.
#
#     Env stripped, for 4b-bis's reason: with PYTHONHOME set, the build
#     machine's own stdlib answers imports the bundle cannot.
# ---------------------------------------------------------------------------

echo "==> bundle sanity: the bundled stdlib is complete"
STDLIB_EXPECTED="$("$BUILD_VENV/bin/python" -c "
import sys
sys.path.insert(0, '$REPO_ROOT/scripts')
import setup_py2app as s
print(','.join(sorted(set(s.STDLIB_PACKAGES) | set(s.STDLIB_INCLUDES))))
")"
if [[ -z "$STDLIB_EXPECTED" ]]; then
  echo "FATAL: setup_py2app.py named no stdlib modules to ship — _stdlib_split()" >&2
  echo "       returned nothing, so this build would repeat the traced-subset" >&2
  echo "       bug the list exists to prevent." >&2
  exit 1
fi

STDLIB_CHECK="$BUILD_DIR/stdlib_check.py"
cat > "$STDLIB_CHECK" <<'STDLIBEOF'
import importlib
import os
import sys

names = os.environ["STDLIB_EXPECTED"].split(",")
missing = []
for name in names:
    try:
        importlib.import_module(name)
    except BaseException as exc:  # noqa: BLE001 - the report IS the product
        missing.append("%s: %s: %s" % (name, exc.__class__.__name__, exc))
print("checked %d, missing %d, prefix %s" % (len(names), len(missing), sys.prefix))
for line in missing[:25]:
    print("   ", line)
STDLIBEOF

for STDLIB_WHO in bundled venv; do
  if [[ "$STDLIB_WHO" == "bundled" ]]; then
    STDLIB_PY="$APP_DIR/Contents/MacOS/python"
  else
    rm -rf "$BUILD_DIR/stdlib-venv"
    # --without-pip: ensurepip is deliberately not in the bundle (DP-3), and
    # this venv exists to answer one question about imports.
    if ! env -u PYTHONHOME -u PYTHONPATH -u VIRTUAL_ENV \
        "$APP_DIR/Contents/MacOS/python" -m venv --without-pip \
        "$BUILD_DIR/stdlib-venv" >/dev/null 2>&1; then
      echo "FATAL: the bundled interpreter cannot create a venv at all — and" >&2
      echo "       every PY-18 environment is built exactly that way." >&2
      exit 1
    fi
    STDLIB_PY="$BUILD_DIR/stdlib-venv/bin/python"
  fi
  # `|| true` inside the substitution, like every smoke above: `set -e` would
  # abort on the ASSIGNMENT and take the diagnostic with it.
  STDLIB_OUT="$(env -u PYTHONHOME -u PYTHONPATH -u VIRTUAL_ENV \
    STDLIB_EXPECTED="$STDLIB_EXPECTED" \
    "$STDLIB_PY" "$STDLIB_CHECK" 2>&1 || true)"
  if ! echo "$STDLIB_OUT" | grep -q ", missing 0,"; then
    echo "FATAL: the $STDLIB_WHO interpreter is missing stdlib modules:" >&2
    echo "$STDLIB_OUT" >&2
    echo "       Every environment the app builds inherits this hole, and it" >&2
    echo "       surfaces inside whichever third-party package imports the" >&2
    echo "       module — nowhere near here. See setup_py2app.STDLIB_*." >&2
    exit 1
  fi
  echo "    $STDLIB_WHO: $(echo "$STDLIB_OUT" | head -1)"
done
rm -rf "$BUILD_DIR/stdlib-venv" "$STDLIB_CHECK"

# ---------------------------------------------------------------------------
# 4b-quater. Shadowing smoke: the frozen stdlib zip must not shadow a venv's
#     own packages. Source builds import setuptools' shim and jaraco.text from
#     their own site-packages; a leftover `_distutils_hack` or `jaraco/__init__`
#     in python312.zip (4a) breaks every one of them, nowhere near this build.
#     keyring's jaraco.* pieces must still import from the zip.
# ---------------------------------------------------------------------------

SHADOW_CHECK="$BUILD_DIR/shadow_check.py"
cat > "$SHADOW_CHECK" <<'SHADOWEOF'
import importlib
import os
import shutil
import sys

site = os.environ["SHADOW_SITE"]
shutil.rmtree(site, ignore_errors=True)
os.makedirs(os.path.join(site, "jaraco", "text"))
with open(os.path.join(site, "jaraco", "text", "__init__.py"), "w") as fh:
    fh.write("")
sys.path.append(site)

bad = []
for name in ("_distutils_hack", "pkg_resources", "setuptools"):
    try:
        importlib.import_module(name)
        bad.append("%s is importable" % name)
    except ModuleNotFoundError:
        pass
try:
    text = importlib.import_module("jaraco.text")
    if not os.path.realpath(text.__file__).startswith(os.path.realpath(site)):
        bad.append("jaraco.text resolved to %s" % text.__file__)
except BaseException as exc:  # noqa: BLE001 - the report IS the product
    bad.append("jaraco.text: %s: %s" % (exc.__class__.__name__, exc))
for name in ("keyring", "jaraco.classes", "jaraco.context", "jaraco.functools"):
    try:
        importlib.import_module(name)
    except BaseException as exc:  # noqa: BLE001
        bad.append("%s: %s: %s" % (name, exc.__class__.__name__, exc))
print("SHADOW-CHECK ok" if not bad else "SHADOW-CHECK FAIL: " + "; ".join(bad))
SHADOWEOF

for SHADOW_WHO in bundled venv; do
  if [[ "$SHADOW_WHO" == "bundled" ]]; then
    SHADOW_PY="$APP_DIR/Contents/MacOS/python"
  else
    rm -rf "$BUILD_DIR/shadow-venv"
    if ! env -u PYTHONHOME -u PYTHONPATH -u VIRTUAL_ENV \
        "$APP_DIR/Contents/MacOS/python" -B -m venv --without-pip \
        "$BUILD_DIR/shadow-venv" >/dev/null 2>&1; then
      echo "FATAL: the bundled interpreter cannot create a venv at all." >&2
      exit 1
    fi
    SHADOW_PY="$BUILD_DIR/shadow-venv/bin/python"
  fi
  # -B: this smoke must not write bytecode into the bundle (codesign seal).
  SHADOW_OUT="$(env -u PYTHONHOME -u PYTHONPATH -u VIRTUAL_ENV \
    SHADOW_SITE="$BUILD_DIR/shadow-site" \
    "$SHADOW_PY" -B "$SHADOW_CHECK" 2>&1 || true)"
  if ! echo "$SHADOW_OUT" | grep -q "^SHADOW-CHECK ok"; then
    echo "FATAL: the $SHADOW_WHO interpreter's frozen stdlib shadows a venv:" >&2
    echo "$SHADOW_OUT" >&2
    echo "       See the 4a prune of python312.zip (_prune_stdlib_zip.py)." >&2
    exit 1
  fi
  echo "    $SHADOW_WHO: shadowing smoke ok"
done
rm -rf "$BUILD_DIR/shadow-venv" "$BUILD_DIR/shadow-site" "$SHADOW_CHECK"

# ---------------------------------------------------------------------------
# 4b-quinquies. Bundled-package import smoke: a venv on the bundled interpreter
#     sees the bundle's own packages (they live in the interpreter's stdlib
#     dir), so a bundled package that cannot import on this Python breaks every
#     runner that does not pin its own copy first. Pillow 13.0.0 did exactly
#     that: `PIL/_typing.py` imports `numbers._IntegralLike`, which exists only
#     on Python 3.15.
# ---------------------------------------------------------------------------

rm -rf "$BUILD_DIR/pil-venv"
if ! env -u PYTHONHOME -u PYTHONPATH -u VIRTUAL_ENV \
    "$APP_DIR/Contents/MacOS/python" -B -m venv --without-pip \
    "$BUILD_DIR/pil-venv" >/dev/null 2>&1; then
  echo "FATAL: the bundled interpreter cannot create a venv at all." >&2
  exit 1
fi
# -B: this smoke must not write bytecode into the bundle (codesign seal).
if ! PIL_OUT="$(env -u PYTHONHOME -u PYTHONPATH -u VIRTUAL_ENV \
    "$BUILD_DIR/pil-venv/bin/python" -B -c "import PIL._typing" 2>&1)"; then
  echo "FATAL: the bundled Pillow cannot import on the bundled interpreter:" >&2
  echo "$PIL_OUT" >&2
  echo "       Cap pillow in pyproject.toml below the release that broke it." >&2
  exit 1
fi
echo "    bundled Pillow imports in a venv on the bundled interpreter"
rm -rf "$BUILD_DIR/pil-venv"

# ---------------------------------------------------------------------------
# 4c. Bundled fused CLI (SPEC §19 DP-3): the `fused` package installed above
#     (a [bundled] requirement, so setup_py2app.py's derivation forces it)
#     ships in the bundle so canvases and sharing work with zero setup. Two
#     artifacts:
#     - Contents/Resources/bin/fused: a terminal wrapper over the SAME baked-in CLI
#       (bundled python + fused_render/_fused_cli.py shim), for commands a user
#       runs in a terminal (e.g. a sign-in). fusedcli.setup_cli_hint names
#       this path when running packaged.
#     - a smoke test invoking real CLI verbs through the shim, so a py2app
#       packaging gap (an untraced dynamic import, a dropped data dir - see
#       setup_py2app.py's fused-deps block) fails the BUILD, not the user's first
#       canvas sync. Runs before signing: the wrapper must exist before the seal.
# ---------------------------------------------------------------------------

echo "==> bundled fused CLI: terminal wrapper + smoke test"
# The wrapper lives under Contents/Resources/bin, NOT Contents/MacOS:
# everything in Contents/MacOS is nested CODE to codesign, and a shell
# script there cannot carry a normal code signature - the bundle seal then
# fails with "code object is not signed at all / In subcomponent: ...fused".
# A script under Resources is sealed by the resource rules instead, which is
# exactly what Apple's bundle format intends for helper scripts.
PYLIB_NAME="$(basename "$APP_PYLIB")"   # e.g. python3.12
WRAPPER_PATH="$APP_DIR/Contents/Resources/bin/fused"
mkdir -p "$(dirname "$WRAPPER_PATH")"
cat > "$WRAPPER_PATH" <<WRAPPER
#!/bin/sh
# fused CLI bundled with ${BUNDLE_NAME}.app - the same interpreter + fused
# package the app's Deploy button uses (fused_render/_fused_cli.py, SPEC §19).
# PYTHONHOME points the bundled python at its own runtime, exactly as the
# app's own smoke tests / py2app launcher do. PYTHONPATH is UNSET (env -u):
# this is meant to be run from a user's shell, and a developer's inherited
# PYTHONPATH would otherwise prepend onto the bundled interpreter's sys.path
# and shadow bundled packages (a different numpy/pydantic/fused) - the same
# hazard deploy.py scrubs when spawning an external interpreter.
HERE="\$(cd "\$(dirname "\$0")" && pwd)"        # .../Contents/Resources/bin
RES="\$(cd "\$HERE/.." && pwd)"                  # .../Contents/Resources
exec env -u PYTHONPATH PYTHONHOME="\$RES" "\$RES/../MacOS/python" "\$RES/lib/${PYLIB_NAME}/fused_render/_fused_cli.py" "\$@"
WRAPPER
chmod +x "$WRAPPER_PATH"

# --help imports the whole click command tree; `workbench canvas validate` on a
# minimal canvas exercises the canvas models (pydantic et al) that canvas sync
# runs on every publish (canvases.py's _SyncManager validates before a push).
SMOKE_CANVAS="$BUILD_DIR/smoke-canvas"
rm -rf "$SMOKE_CANVAS"
mkdir -p "$SMOKE_CANVAS"
printf '[canvas]\nname = "smoke"\n' > "$SMOKE_CANVAS/canvas.toml"
smoke_probe() {
  if ! PROBE_OUT="$("$WRAPPER_PATH" "$@" 2>&1)"; then
    echo "FATAL: bundled fused CLI failed on: fused $*" >&2
    echo "$PROBE_OUT" >&2
    echo "(a py2app packaging gap? see setup_py2app.py's fused packages block)" >&2
    exit 1
  fi
}
smoke_probe --help
smoke_probe share --help
smoke_probe workbench canvas validate "$SMOKE_CANVAS"
rm -rf "$SMOKE_CANVAS"
echo "    fused --help / share --help / workbench canvas validate OK"

# ---------------------------------------------------------------------------
# 4d-bis. Bundle uv (D176). NOT a convenience: the install loader (SPEC PY-18)
#     builds a per-script venv for the few templates whose deps are too heavy to
#     bundle, and on macOS it has no other way to do it. `fused`'s venv builder
#     prefers `uv venv` and falls back to `<python> -m venv` — and this bundle
#     ships NO `venv`, `ensurepip` or `pip` module at all (py2app copies only what
#     setup_py2app.py names). Measured on an installed DMG without uv on PATH:
#     `RuntimeError: Failed to create venv ...: No module named venv`. So without
#     this, opening a .pptx trades one dead end ("pip install python-pptx", which
#     a DMG user cannot do) for another.
#
#     uv is also the RIGHT mechanism rather than merely the available one:
#     upstream's venvs.py prefers it precisely because it needs no ensurepip
#     bootstrap, "which matters when `exe` is an embedded/packaged interpreter (a
#     py2app .app's python)". Verified against the mounted bundle: `uv venv
#     --python <Contents/MacOS/python>` succeeds and `uv pip install` into it
#     works, because uv constructs venvs itself instead of importing `venv`.
#
#     The Linux AppImage (build_linux_appimage.sh) already ships uv next to its
#     python; this brings macOS in line. Copied from the build host's uv, like
#     that build does.
# ---------------------------------------------------------------------------

echo "==> bundling uv"
# FUSED_RENDER_UV_SRC names a uv binary for the target arch when the one on PATH
# is not (a Rosetta x86_64 build on an Apple Silicon Mac, whose uv is arm64).
UV_SRC="${FUSED_RENDER_UV_SRC:-$(command -v uv || true)}"
if [[ -z "$UV_SRC" ]]; then
  echo "FATAL: uv not found on PATH, but the bundle needs it: the install loader" >&2
  echo "       cannot build a script venv without it (no venv/ensurepip/pip in" >&2
  echo "       this bundle), so heavy-dependency templates would dead-end." >&2
  echo "       Install uv (https://docs.astral.sh/uv/) and re-run." >&2
  exit 1
fi
# The host's uv is copied as-is, so a host/target mismatch would ship a uv that
# cannot exec on the user's Mac — the smoke below would not catch it under Rosetta.
UV_ARCHS="$(lipo -archs "$UV_SRC" 2>/dev/null || true)"
if [[ " $UV_ARCHS " != *" $ARCH "* ]]; then
  echo "FATAL: $UV_SRC is ${UV_ARCHS:-not a Mach-O}, not $ARCH. Point FUSED_RENDER_UV_SRC at a $ARCH uv" >&2
  echo "       (https://github.com/astral-sh/uv/releases: uv-x86_64-apple-darwin / uv-aarch64-apple-darwin)." >&2
  exit 1
fi
UV_DEST="$APP_DIR/Contents/Resources/bin/uv"
mkdir -p "$(dirname "$UV_DEST")"
cp "$UV_SRC" "$UV_DEST"
chmod +x "$UV_DEST"
# `|| true` so `set -e` does not
# abort on the assignment and take the diagnostic with it.
UV_SMOKE_OUT="$("$UV_DEST" --version || true)"
if ! echo "$UV_SMOKE_OUT" | grep -q "^uv "; then
  echo "FATAL: bundled uv failed to report its version:" >&2
  echo "$UV_SMOKE_OUT" >&2
  exit 1
fi
echo "    $UV_SMOKE_OUT"

# 4e. The apple tier's Swift helper (D700, fused_render/ai/apple/). Lands in
#     Contents/MacOS beside the interpreter — `host.py` looks for it there when
#     `sys.frozen == "macosx_app"` — and is a plain Mach-O, so the signing
#     sweep (step 5) picks it up with no extra rule.
#
#     The binary links macOS-26-only frameworks, so it needs an Xcode 26
#     selected — which is why the DMG builds on a macos-26 runner (and why the
#     interpreter is a python.org-style framework, see step 1). Built in place
#     when the SDK is there; FUSED_RENDER_APPLE_HELPER_SRC hands in a prebuilt
#     one instead; anything else ships WITHOUT it and the tier's probe says so
#     ("this build of the app ships without the Apple helper"). Missing is
#     fatal only for a release build (a Developer ID identity configured), so
#     a dev DMG on an older Mac never fails over an optional tier.
#
#     x86_64 builds skip it outright: FoundationModels needs Apple Silicon,
#     host.py refuses the tier on Intel, and the helper is arm64-only.
echo "==> bundling the apple tier helper"
APPLE_HELPER_DEST="$APP_DIR/Contents/MacOS/fused-apple-ai"
APPLE_HELPER_SRC="${FUSED_RENDER_APPLE_HELPER_SRC:-}"
if [[ -z "$APPLE_HELPER_SRC" && "$ARCH" == "arm64" ]]; then
  APPLE_SDK_MAJOR="$(xcrun --sdk macosx --show-sdk-version 2>/dev/null | cut -d. -f1 || echo 0)"
  if [[ "${APPLE_SDK_MAJOR:-0}" -ge 26 ]]; then
    APPLE_HELPER_SRC="$BUILD_DIR/fused-apple-ai"
    bash "$REPO_ROOT/scripts/build_apple_helper.sh" "$APPLE_HELPER_SRC"
  fi
fi
if [[ "$ARCH" != "arm64" ]]; then
  echo "    skipped: $ARCH build (the apple tier needs Apple Silicon)"
elif [[ -n "$APPLE_HELPER_SRC" && -f "$APPLE_HELPER_SRC" ]]; then
  cp "$APPLE_HELPER_SRC" "$APPLE_HELPER_DEST"
  chmod +x "$APPLE_HELPER_DEST"
  echo "    $(file -b "$APPLE_HELPER_DEST" | cut -c1-80)"
elif [[ -n "${FUSED_RENDER_CODESIGN_IDENTITY:-}" ]]; then
  echo "FATAL: a release build needs the apple tier helper; select an Xcode 26 (xcode-select -s)" >&2
  echo "       or set FUSED_RENDER_APPLE_HELPER_SRC to a binary built by scripts/build_apple_helper.sh" >&2
  exit 1
else
  echo "    skipped: no prebuilt helper and no macOS 26 SDK here (the apple tier will report itself unavailable)"
fi

# ---------------------------------------------------------------------------
# 4e-bis. The Chromium engine (D1415, fused_render/chromium). Built here from
#     native/ by native/build.sh (CMake + the CEF binary distribution the
#     manifest pins, ~200 MB, cached under native/.cef-cache — release.yml
#     caches it by manifest hash) and seated at Contents/Frameworks/
#     FusedChromium/, build.sh's own output layout, which is what
#     `FRChromiumEngine` opens; `chromium.engine_dir()` finds it there. No
#     separate artifact, release, pin or download: the engine is part of the
#     app it was built with, and its version is the app's.
#
#     Nested bundles in a plain subdirectory of Frameworks pass `codesign
#     --verify --strict`; plain FILES there do not (Developer ID sealing
#     failed on a marker file, 2026-10-22), so build.sh's engine.json is
#     moved to Contents/Resources/chromium-engine.json (chromium.BUNDLED_INFO).
#
#     An arch the manifest pins no CEF for (x86_64 today: Apple silicon only,
#     owner 2026-10-21) ships WITHOUT it — the row says so and every window
#     is WebKit. For a pinned arch the build is FATAL when it fails in a
#     release build (a Developer ID identity configured: the default-on
#     preference would silently mean WebKit) and a warning for a dev DMG,
#     the apple-helper rule (4e). cmake is what a dev Mac may lack.
#
#     Must run BEFORE 4f / 4f-bis (its Mach-Os are checked like everything
#     else: CEF 150 carries minos 12.0, the manifest's `min_macos`; below it
#     the app runs with WebKit windows, D1761) and before signing (step 5),
#     which signs the engine as bundles, inside out, with the helper
#     entitlements.
#
#     The engine must sit INSIDE the app bundle (it does, here): the helpers
#     run in Chromium's macOS sandbox, whose policy lets them read the main
#     bundle and little else; an engine outside it runs them unsandboxed
#     (FRChromiumEngine.mm, D1761). The sandbox needs no entitlement: it is
#     seatbelt, not the App Sandbox.
# ---------------------------------------------------------------------------
echo "==> building the Chromium engine"
CHROMIUM_DEST="$APP_DIR/Contents/Frameworks/FusedChromium"
rm -rf "$CHROMIUM_DEST"
# Set when a pinned arch ends up without its engine. The FATAL checks here
# only see FUSED_RENDER_CODESIGN_IDENTITY; a release signed with an identity
# step 5 auto-detects from the keychain would otherwise sail past them, so
# step 5 re-checks this flag once SIGN_IDENTITY is resolved.
CHROMIUM_MISSING=""
# Pinned = the manifest names a CEF for this arch, either way native/build.sh
# fetches it (cef_source.py: `cef_download` url + sha256, D1761, or the CDN's
# `cef_sha1`); exit 2 = nothing pinned, any other failure is a broken pin.
CHROMIUM_PINNED=""
CEF_SOURCE_RC=0
python3 "$REPO_ROOT/fused_render/chromium/native/cef_source.py" \
  "$REPO_ROOT/fused_render/chromium/manifest.json" "$ARCH" >/dev/null || CEF_SOURCE_RC=$?
case "$CEF_SOURCE_RC" in
  0) CHROMIUM_PINNED="yes" ;;
  2) ;;
  *) echo "FATAL: fused_render/chromium/manifest.json has a malformed CEF pin for $ARCH" >&2; exit 1 ;;
esac
if [[ -z "$CHROMIUM_PINNED" ]]; then
  echo "    skipped: the manifest pins no CEF for $ARCH (new windows use WebKit on this build)"
elif ! command -v cmake >/dev/null 2>&1; then
  if [[ -n "${FUSED_RENDER_CODESIGN_IDENTITY:-}" ]]; then
    echo "FATAL: a release build needs the Chromium engine, and cmake is not installed (brew install cmake)" >&2
    exit 1
  fi
  echo "    skipped: cmake not installed (brew install cmake; this DMG's windows use WebKit)"
  CHROMIUM_MISSING="cmake is not installed"
else
  CHROMIUM_OUT="$BUILD_DIR/chromium-engine"
  if bash "$REPO_ROOT/fused_render/chromium/native/build.sh" "$ARCH" "$CHROMIUM_OUT"; then
    mkdir -p "$APP_DIR/Contents/Frameworks"
    # ditto keeps the symlinks (Versions/Current) the frameworks are made of.
    ditto "$CHROMIUM_OUT/FusedChromium" "$CHROMIUM_DEST"
    mv "$CHROMIUM_DEST/engine.json" "$APP_DIR/Contents/Resources/chromium-engine.json"
    if ! STRAY="$(find "$CHROMIUM_DEST" -maxdepth 1 -mindepth 1 ! -name '*.framework' ! -name '*.app')"; then
      echo "FATAL: failed to scan $CHROMIUM_DEST for non-bundle entries" >&2
      exit 1
    fi
    if [[ -n "$STRAY" ]]; then
      echo "FATAL: non-bundle entries in $CHROMIUM_DEST (strict sealing refuses them):" >&2
      echo "$STRAY" >&2
      exit 1
    fi
    # The helpers enter Chromium's macOS sandbox before anything else
    # (D1761, FRHelperMain.mm): a helper that cannot load this dylib exits
    # at once, and a GPU helper that cannot start takes the whole app down.
    if [[ ! -f "$CHROMIUM_DEST/Chromium Embedded Framework.framework/Libraries/libcef_sandbox.dylib" ]]; then
      echo "FATAL: the engine has no Libraries/libcef_sandbox.dylib (its helpers would not start)" >&2
      exit 1
    fi
    "$BUILD_VENV/bin/python" - "$APP_DIR/Contents/Resources/chromium-engine.json" "$ARCH" "$CHROMIUM_DEST" <<'PYEOF'
import sys
from fused_render import chromium
info = chromium.check_engine_info(sys.argv[1], arch=sys.argv[2])
print("    engine (CEF %s, %s) -> %s" % (info["cef_version"], info["arch"], sys.argv[3]))
PYEOF
  elif [[ -n "${FUSED_RENDER_CODESIGN_IDENTITY:-}" ]]; then
    echo "FATAL: a release build needs the Chromium engine and native/build.sh failed" >&2
    exit 1
  else
    echo "    skipped: native/build.sh failed (this DMG's windows use WebKit)"
    rm -rf "$CHROMIUM_DEST"
    CHROMIUM_MISSING="native/build.sh failed"
  fi
fi

# ---------------------------------------------------------------------------
# 4f. Every Mach-O we ship must run on the OLDEST macOS the bundle claims to
#     support in practice. Read-only, so it can sit anywhere before signing.
#
#     This is the guard D468 asked for before the runner could move forward:
#     the build host is now NEWER than most users' Macs, and two independent
#     things pick up the host's OS floor without any flag of ours saying so —
#       - the interpreter, if it is a Homebrew bottle (step 1 refuses that for
#         a release; this checks the outcome rather than the intent);
#       - wheels: pip picks the platform tag from `platform.mac_ver()` of the
#         HOST, so a package that publishes both `macosx_11_0_arm64` and
#         `macosx_15_0_arm64` wheels gives us the 15_0 one on a 26 runner.
#         MACOSX_DEPLOYMENT_TARGET does not steer that choice; do not add it
#         here expecting it to. When this trips on a wheel, the fix is per
#         package (pin a version that ships only the old tag, or build it).
#
#     Threshold 13.0, not the Info.plist's LSMinimumSystemVersion (11.0):
#     numpy's default arm64 wheel is `macosx_14_0_arm64`; its macOS-11 wheel is
#     forced in step 2 (D1325), so 13.0 holds. `LC_BUILD_VERSION`'s minos is what dyld compares against the running
#     OS; older linkers wrote `LC_VERSION_MIN_MACOSX` instead, read the same.
#     Exempt, and listed rather than hidden:
#       - Contents/MacOS/fused-apple-ai: minos 26 by design, host.py never
#         spawns it below that (D700).
# ---------------------------------------------------------------------------
MINOS_FLOOR="${FUSED_RENDER_MACOS_FLOOR:-13.0}"
MINOS_EXEMPT=("Contents/MacOS/fused-apple-ai")
echo "==> bundle sanity: no Mach-O requires a macOS newer than ${MINOS_FLOOR}"
for rel in "${MINOS_EXEMPT[@]}"; do
  if [[ -f "$APP_DIR/$rel" ]]; then
    v="$(otool -l "$APP_DIR/$rel" 2>/dev/null | awk '/LC_BUILD_VERSION/{b=1} b&&/minos/{print $2; exit}')"
    echo "    exempt: $rel (minos ${v:-?})"
  fi
done
MINOS_REPORT="$(find "$APP_DIR" -type f \( -name '*.so' -o -name '*.dylib' -o -perm -u+x \) \
    ! -path "$APP_DIR/Contents/MacOS/fused-apple-ai" -print0 \
  | xargs -0 -n 64 sh -c 'for f do
      case "$(head -c 4 "$f" | od -An -tx1 | tr -d " \n")" in
        cffaedfe|cafebabe|feedfacf) ;;
        *) continue ;;
      esac
      v="$(otool -l "$f" 2>/dev/null | awk "/LC_BUILD_VERSION/{b=1} b&&/minos/{print \$2; exit} /LC_VERSION_MIN_MACOSX/{m=1} m&&/version/{print \$2; exit}")"
      if [ -n "$v" ]; then printf "%s %s\n" "$v" "$f"; fi
    done' _ | sort -t. -k1,1n -k2,2n | tail -5)"
MINOS_MAX="$(echo "$MINOS_REPORT" | tail -1 | cut -d" " -f1)"
echo "    highest minos in the bundle: ${MINOS_MAX:-none} (floor ${MINOS_FLOOR})"
if [[ -n "$MINOS_MAX" ]] && [[ "$(printf '%s\n%s\n' "$MINOS_FLOOR" "$MINOS_MAX" | sort -t. -k1,1n -k2,2n | tail -1)" != "$MINOS_FLOOR" ]]; then
  echo "FATAL: the bundle carries code that will not load below macOS ${MINOS_MAX}:" >&2
  echo "$MINOS_REPORT" | sed "s|$APP_DIR/||; s|^|       |" >&2
  echo "       Either the interpreter is a per-OS bottle (see step 1) or pip picked a newer" >&2
  echo "       wheel tag on this host (see this step's comment). Fix the source, do not raise the floor." >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# 4f-bis. Every Mach-O we ship must carry a slice for $ARCH. Read-only, same
#     scan as 4f. Two ways one would not, neither visible to the smokes above:
#     a binary copied from the host rather than resolved for the target (uv is
#     checked at its own step, this catches the next one), and an x86_64 build
#     run under Rosetta, where an arm64-only binary still executes fine at build
#     time on the Apple Silicon host and fails only on a real Intel Mac. Fat
#     binaries pass when one of their slices is $ARCH. `lipo -archs` failing
#     means the magic matched but the file is not Mach-O (a Java class shares
#     `cafebabe`) — skipped, not counted.
# ---------------------------------------------------------------------------
echo "==> bundle sanity: every Mach-O carries ${ARCH}"
ARCH_MISSES="$(find "$APP_DIR" -type f \( -name '*.so' -o -name '*.dylib' -o -perm -u+x \) -print0 \
  | ARCH="$ARCH" xargs -0 -n 64 sh -c 'for f do
      case "$(head -c 4 "$f" | od -An -tx1 | tr -d " \n")" in
        cffaedfe|cafebabe|cafebabf|feedfacf) ;;
        *) continue ;;
      esac
      a="$(lipo -archs "$f" 2>/dev/null)" || continue
      case " $a " in
        *" $ARCH "*) ;;
        *) printf "%s %s\n" "$a" "$f" ;;
      esac
    done' _)"
if [[ -n "$ARCH_MISSES" ]]; then
  echo "FATAL: the bundle carries code with no ${ARCH} slice:" >&2
  echo "$ARCH_MISSES" | sed "s|$APP_DIR/||; s|^|       |" >&2
  exit 1
fi
echo "    OK"

# ---------------------------------------------------------------------------
# 5. Code signing (D73, realizes the D35 hook). Two modes:
#
#    - Developer ID (recommended for distribution): signs the whole bundle
#      inside-out with the hardened runtime, a secure timestamp, and the
#      entitlements the bundled Python + native libs need. This is the
#      prerequisite for notarization (step 6b) AND the general form of the D72
#      Downloads-prompt fix: with one stable Team ID signing the app stub and
#      the nested `python` the executor spawns, macOS attributes that worker's
#      protected-folder access to the app, so the permission prompt appears
#      once for the app instead of once per subprocess (covers user code too,
#      not just the in-process built-in readers).
#    - Ad-hoc (default when no identity is configured): unchanged prior
#      behavior. py2app already ad-hoc signs on Apple Silicon (unsigned
#      binaries won't launch), but we re-sign deterministically over the whole
#      bundle. Launches locally (right-click -> Open once); not distributable
#      without Gatekeeper warnings.
#
#    Identity resolution is keychain-based (see docs/signing.md):
#      FUSED_RENDER_CODESIGN_IDENTITY  explicit identity (a "Developer ID
#                                      Application: NAME (TEAMID)" string or a
#                                      cert SHA-1). If unset, auto-detect a
#                                      single "Developer ID Application" cert
#                                      from the keychain; several -> stop and
#                                      ask; none -> ad-hoc fallback.
#      FUSED_RENDER_CODESIGN_KEYCHAIN  optional keychain to search / sign from
#                                      (a dedicated, unlocked keychain in CI).
#                                      Path must not contain spaces.
# ---------------------------------------------------------------------------

# Escape hatch for size-measurement / dev iteration builds: skip signing
# entirely (both Developer ID and ad-hoc). The resulting app may not LAUNCH
# on Apple Silicon (unsigned binaries are refused), but the DMG is byte-for-
# byte comparable for size work and the pre-sign smoke tests above still
# validate the bundle. Never use for a distributable build.
# Enabled only by the exact value "1" — a leftover "0"/"false" in the
# environment must not silently ship an unsigned build.
if [[ "${FUSED_RENDER_SKIP_CODESIGN:-}" == "1" ]]; then
  echo "==> FUSED_RENDER_SKIP_CODESIGN set -> skipping codesign (measurement build)"
  SIGN_IDENTITY=""
else

KC_PATH="${FUSED_RENDER_CODESIGN_KEYCHAIN:-}"
KC_OPT=""
[[ -n "$KC_PATH" ]] && KC_OPT="--keychain $KC_PATH"

SIGN_IDENTITY=""
if [[ -n "${FUSED_RENDER_CODESIGN_IDENTITY:-}" ]]; then
  SIGN_IDENTITY="$FUSED_RENDER_CODESIGN_IDENTITY"
else
  # `security find-identity` takes the keychain as a positional arg (empty
  # expands to nothing = search the default list). grep|sed pulls the cert
  # SHA-1 (unambiguous, unlike the display name) out of a line like:
  #   1) A1B2..F "Developer ID Application: Jane Dev (TEAMID)"
  IDENTITY_LINES="$(security find-identity -v -p codesigning $KC_PATH 2>/dev/null \
    | grep 'Developer ID Application' || true)"
  IDENTITY_COUNT="$(printf '%s' "$IDENTITY_LINES" | grep -c 'Developer ID Application' || true)"
  if [[ "$IDENTITY_COUNT" -eq 1 ]]; then
    SIGN_IDENTITY="$(printf '%s\n' "$IDENTITY_LINES" | sed -E 's/^ *[0-9]+\) +([0-9A-Fa-f]+) .*/\1/')"
  elif [[ "$IDENTITY_COUNT" -gt 1 ]]; then
    echo "FATAL: multiple 'Developer ID Application' identities in the keychain." >&2
    echo "       Set FUSED_RENDER_CODESIGN_IDENTITY to pick one of:" >&2
    printf '%s\n' "$IDENTITY_LINES" >&2
    exit 1
  fi
fi

if [[ -n "$SIGN_IDENTITY" ]]; then
  echo "==> Developer ID signing (hardened runtime): $SIGN_IDENTITY"
  if [[ -n "$CHROMIUM_MISSING" ]]; then
    echo "FATAL: a Developer ID build needs the Chromium engine, and step 4e-bis skipped it: $CHROMIUM_MISSING" >&2
    exit 1
  fi

  # Entitlements the bundled interpreter + native stack need under the
  # hardened runtime. Build artifact, not committed.
  ENTITLEMENTS="$BUILD_DIR/entitlements.plist"
  cat > "$ENTITLEMENTS" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <!-- The bundled CPython loads third-party native libs (numpy, pyarrow,
       duckdb, ...) not signed by our Team; without this, hardened-runtime
       library validation refuses to load them. -->
  <key>com.apple.security.cs.disable-library-validation</key><true/>
  <!-- Python and some numeric/JIT libs allocate & execute code at runtime. -->
  <key>com.apple.security.cs.allow-jit</key><true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>
  <!-- app.py points the bundled interpreter/worker at its own runtime via
       PYTHONHOME etc. -->
  <key>com.apple.security.cs.allow-dyld-environment-variables</key><true/>
  <!-- fused.capture.audio records the microphone (SPEC §45). Under the
       hardened runtime this entitlement is what makes the TCC prompt possible
       at all: without it the mic is refused outright, prompt or no prompt.
       Screen recording needs no entitlement — only the System Settings grant. -->
  <key>com.apple.security.device.audio-input</key><true/>
  <!-- A page's `getUserMedia({video})` in one of our windows (the AI
       Playground's Webcam button). Same rule as the microphone: the
       NSCameraUsageDescription string alone is not enough under the hardened
       runtime — tccd logs "requires entitlement com.apple.security.device.camera
       but it is missing ... Policy disallows prompt" and refuses WITHOUT a
       prompt. Chromium then hands the page a track that never carries a frame,
       so the viewfinder is a black box rather than an error. The check is on
       the RESPONSIBLE process — this app — even when the Plugin helper is the
       one opening the device. Ad-hoc builds (signed without the hardened runtime) never hit
       this, which is why it was only ever seen in a shipped DMG. -->
  <key>com.apple.security.device.camera</key><true/>
</dict>
</plist>
PLIST

  # Inside-out: every nested Mach-O must carry a valid Developer ID signature +
  # hardened runtime + timestamp before the enclosing .app, or notarization
  # rejects the bundle. --deep is deliberately NOT used (Apple advises against
  # it for distribution and it skips nested executables like the bundled
  # `python`); we enumerate every Mach-O by magic bytes (same detection as the
  # sanity check above) and sign each, then seal the .app last.
  # The Chromium engine (4e-bis) is signed as BUNDLES, inside out, before the
  # flat sweep below — and excluded from that sweep. Signing a framework's or
  # helper's main executable as a bare file, with the app's entitlements,
  # would break that bundle's seal, and notarization validates nested bundles
  # as bundles. Same recipe as fused_render/chromium/native/build.sh: the CEF
  # dylibs, the CEF framework, our wrapper framework, then the five helper
  # apps with Chromium's helper entitlements (JIT for V8, library validation
  # off because they load the CEF framework from outside their own bundle).
  if [[ -d "$CHROMIUM_DEST" ]]; then
    echo "==> signing the Chromium engine (bundles, inside out)"
    CHROMIUM_ENTITLEMENTS="$BUILD_DIR/chromium-helper-entitlements.plist"
    cat > "$CHROMIUM_ENTITLEMENTS" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.cs.allow-jit</key><true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>
  <key>com.apple.security.cs.disable-library-validation</key><true/>
  <key>com.apple.security.cs.allow-dyld-environment-variables</key><true/>
  <!-- getUserMedia from a page in a Chromium window is serviced by a helper
       (the Plugin one, in tccd's log) with the app as the responsible process.
       tccd judges the responsible process's entitlements, which the app block
       above carries; these mirror them on the accessing process so the grant
       does not depend on that attribution. -->
  <key>com.apple.security.device.audio-input</key><true/>
  <key>com.apple.security.device.camera</key><true/>
</dict>
</plist>
PLIST
    CEF_FW="$CHROMIUM_DEST/Chromium Embedded Framework.framework"
    while IFS= read -r -d '' lib; do
      apple_retry codesign --force --options runtime --timestamp $KC_OPT -s "$SIGN_IDENTITY" "$lib"
    done < <(find "$CEF_FW/Versions/A/Libraries" -type f -name '*.dylib' -print0 2>/dev/null)
    apple_retry codesign --force --options runtime --timestamp $KC_OPT -s "$SIGN_IDENTITY" "$CEF_FW"
    apple_retry codesign --force --options runtime --timestamp $KC_OPT -s "$SIGN_IDENTITY" "$CHROMIUM_DEST/FusedChromium.framework"
    for helper in "$CHROMIUM_DEST"/*.app; do
      apple_retry codesign --force --options runtime --timestamp --entitlements "$CHROMIUM_ENTITLEMENTS" \
        $KC_OPT -s "$SIGN_IDENTITY" "$helper"
    done
    codesign --verify --strict "$CHROMIUM_DEST/FusedChromium.framework"
    codesign --verify --strict "$CHROMIUM_DEST/Fused Render Helper.app"
  fi

  echo "==> signing nested Mach-O binaries"
  # find -exec ... {} + emits NUL-delimited Mach-O paths, read back with
  # `read -d ''`. NOT `find -print0 | xargs -0 -I{} sh -c ...`: BSD xargs -I{}
  # aborts with "command line cannot be assembled, too long" over the ~375
  # Mach-O files in this bundle and, because the old `|| true` swallowed the
  # failure, the loop ran on an EMPTY list - shipping ad-hoc-signed nested
  # dylibs that notarization then rejected ("not signed with a valid Developer
  # ID certificate" / "does not include a secure timestamp").
  signed_count=0
  while IFS= read -r -d '' macho; do
    apple_retry codesign --force --options runtime --timestamp \
      --entitlements "$ENTITLEMENTS" $KC_OPT -s "$SIGN_IDENTITY" "$macho"
    signed_count=$((signed_count + 1))
  done < <(
    # The engine subtree is already sealed as bundles above (see 4e-bis).
    find "$APP_DIR" -path "$CHROMIUM_DEST" -prune -o -type f -exec sh -c '
      for f do
        case "$(head -c4 "$f" | xxd -p)" in
          cffaedfe|cafebabe|feedfacf|feedface|cefaedfe|bebafeca) printf "%s\0" "$f" ;;
        esac
      done
    ' _ {} +
  )
  echo "    signed $signed_count nested binaries"
  if [[ "$signed_count" -eq 0 ]]; then
    echo "FATAL: found no nested Mach-O binaries to sign — detection is broken;" >&2
    echo "       refusing to seal a bundle whose nested code is unsigned." >&2
    exit 1
  fi
  echo "==> sealing the app bundle"
  apple_retry codesign --force --options runtime --timestamp \
    --entitlements "$ENTITLEMENTS" $KC_OPT -s "$SIGN_IDENTITY" "$APP_DIR"
  codesign --verify --strict --verbose=2 "$APP_DIR"
else
  echo "==> no Developer ID identity configured -> ad-hoc codesigning (local use only)"
  echo "    Set FUSED_RENDER_CODESIGN_IDENTITY, or add a Developer ID Application"
  echo "    cert to your keychain, to produce a distributable build. See docs/signing.md."
  codesign --force --deep -s - "$APP_DIR"
fi

fi  # FUSED_RENDER_SKIP_CODESIGN

# ---------------------------------------------------------------------------
# 6. DMG via dmgbuild: app + Applications symlink, compressed ULFO
# ---------------------------------------------------------------------------
# The window the user sees on open is part of the deliverable: a fixed-size
# icon view, the app on the left, the Applications link on the right, on a
# drawn background (scripts/dmg_background.py: light canvas, the app's
# sparkle glyph scattered around, a small "drag into Applications" line).
# Before this the image carried no layout at all: whatever view the user's
# Finder was last in, both icons wherever it put them, and no cue that
# anything had to be dragged. The background is generated here, 1x and @2x,
# and dmgbuild folds the pair into one HiDPI TIFF. People who double-click
# the app in the image instead of dragging are a separate case (an
# installer, or an in-app "move to Applications" prompt), not this layout's
# job.

echo "==> rendering dmg background"
DMG_BACKGROUND="$BUILD_DIR/dmg-background.png"
"$BUILD_VENV/bin/python" "$REPO_ROOT/scripts/dmg_background.py" "$DMG_BACKGROUND" \
  --caption "Drag $(PYTHONPATH="$REPO_ROOT" \
    python3 -c "from fused_render import _flavor; print(_flavor.display_name())") into Applications"
test -f "$DMG_BACKGROUND" && test -f "${DMG_BACKGROUND%.png}@2x.png"

echo "==> building dmg"
DMGBUILD_SETTINGS="$BUILD_DIR/dmgbuild_settings.py"
cat > "$DMGBUILD_SETTINGS" <<'PYEOF'
# Generated by build_dmg.sh - not committed.
import os

application = defines.get("app")  # noqa: F821 (dmgbuild injects `defines`)
appname = os.path.basename(application)

files = [application]
symlinks = {"Applications": "/Applications"}
# ULFO (LZFSE) compresses this bundle notably tighter than the classic UDZO
# (zlib) and mounts faster; needs macOS 10.11+ to open, well under the app's
# own LSMinimumSystemVersion of 11.0 (setup_py2app.py).
format = "ULFO"

# Finder window layout (see the step comment in build_dmg.sh). Coordinates
# are points. The background is 760x496 (scripts/dmg_background.py), the
# window 40pt taller for its title bar; window_rect's origin is measured
# from the bottom of the screen. The icon centers match the clear areas the
# background leaves for them.
background = defines.get("background")  # noqa: F821
window_rect = ((200, 160), (760, 536))
default_view = "icon-view"
icon_size = 160
text_size = 16
icon_locations = {
    appname: (225, 218),
    "Applications": (535, 218),
    # The image's own housekeeping files. Finder hides dot-files, but a Mac
    # with "show hidden files" on (Cmd-Shift-.) shows them anyway, the
    # hidden flag included (only .DS_Store stays invisible), and with no
    # position of their own they land wherever the grid puts them, on top
    # of the artwork. Parked below the window's 496pt content area instead:
    # out of sight on every Mac, reachable only by scrolling down.
    ".background.tiff": (380, 700),
    ".fseventsd": (380, 700),
    ".VolumeIcon.icns": (380, 700),
    ".Trashes": (380, 700),
}
show_status_bar = False
show_tab_view = False
show_toolbar = False
show_pathbar = False
show_sidebar = False
show_icon_preview = False
arrange_by = None
label_pos = "bottom"
PYEOF

rm -f "$DMG_PATH"
# The volume name is what Finder shows for the mounted image: the brand, with
# its space. The DMG's file name keeps APP_NAME (no space) for URLs and the
# updater's download parsing.
"$BUILD_VENV/bin/dmgbuild" -s "$DMGBUILD_SETTINGS" -D app="$APP_DIR" -D background="$DMG_BACKGROUND" \
  "$BUNDLE_NAME" "$DMG_PATH"

# ---------------------------------------------------------------------------
# 6b. Notarize + staple (optional, D73). Runs only when a notarytool keychain
#     profile is configured; requires a Developer ID signature (ad-hoc can't be
#     notarized). Submits the finished DMG, waits for Apple's verdict, and
#     staples the ticket so the DMG passes Gatekeeper on download with no
#     network round-trip; the app it carries is notarized and launches without
#     the right-click -> Open dance.
#
#     Store the profile once, then it lives in the keychain:
#       xcrun notarytool store-credentials FUSED_RENDER_NOTARY \
#         --apple-id you@example.com --team-id TEAMID --password <app-specific-pw>
#     (or --key/--key-id/--issuer for an App Store Connect API key). Then:
#       FUSED_RENDER_NOTARY_PROFILE=FUSED_RENDER_NOTARY bash scripts/build_dmg.sh
#     See docs/signing.md.
# ---------------------------------------------------------------------------

if [[ -n "${FUSED_RENDER_NOTARY_PROFILE:-}" ]]; then
  if [[ "${FUSED_RENDER_SKIP_CODESIGN:-}" == "1" ]]; then
    echo "FATAL: FUSED_RENDER_NOTARY_PROFILE and FUSED_RENDER_SKIP_CODESIGN are both set —" >&2
    echo "       the app is completely unsigned; there is nothing to notarize." >&2
    exit 1
  fi
  if [[ -z "$SIGN_IDENTITY" ]]; then
    echo "FATAL: FUSED_RENDER_NOTARY_PROFILE is set but the app was signed ad-hoc." >&2
    echo "       Notarization requires a Developer ID signature — configure" >&2
    echo "       FUSED_RENDER_CODESIGN_IDENTITY (see docs/signing.md)." >&2
    exit 1
  fi
  echo "==> notarizing $DMG_PATH (profile: $FUSED_RENDER_NOTARY_PROFILE)"
  xcrun notarytool submit "$DMG_PATH" \
    --keychain-profile "$FUSED_RENDER_NOTARY_PROFILE" --wait
  echo "==> stapling notarization ticket"
  apple_retry xcrun stapler staple "$DMG_PATH"
  apple_retry xcrun stapler validate "$DMG_PATH"
else
  echo "==> skipping notarization (FUSED_RENDER_NOTARY_PROFILE unset)"
fi

# ---------------------------------------------------------------------------
# 7. Hygiene: drop the built .app copies once they're sealed in the DMG.
#    Leaving live .app bundles sitting in a gitignored build/ dir is a
#    Spotlight/Time Machine indexing trap and an easy source of "which copy
#    did I actually test" confusion; the DMG in dist/ is the deliverable.
#    (The build venv is kept - it's a build tool, not a build artifact, and
#    keeping it makes repeat builds much faster.)
# ---------------------------------------------------------------------------

rm -rf "$APP_DIR" "$ICONSET_DIR"
# The wheel build baked the ref into the SOURCE tree (a gitignored file).
# Leaving it there turns the next editable dev run or pytest into that branch
# silently. The wheel already carries its own copy.
rm -f "$REPO_ROOT/fused_render/_baked_branch.py"

echo "==> done: $DMG_PATH ($(du -h "$DMG_PATH" | cut -f1))"
