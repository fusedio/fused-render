#!/usr/bin/env bash
# Build the Fused Render Linux desktop app as a single-file AppImage.
#
# Stages: wheel build → relocatable CPython → pip install the desktop extra →
# pre-install DuckDB extensions → copy uv → smoke tests → package. The result
# is dist/FusedRender-<version>-x86_64.AppImage: download, `chmod +x`, run — no
# admin, no package manager.
#
# x86_64 only for now (aarch64 is a documented follow-up). Runs on Linux;
# `bash -n` / shellcheck verify it off-Linux, and CI (Task 8) runs it for real.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUILD_DIR="$REPO_ROOT/build/linux"
STAGE_DIR="$BUILD_DIR/AppDir"
PYTHON_ROOT="$STAGE_DIR/usr/python"
DIST_DIR="$REPO_ROOT/dist"
ARCH="x86_64"

# Pinned tool versions, verified by SHA256: the runtime ships inside the AppImage
# and the tool builds it, so neither may change under a release.
APPIMAGETOOL_VERSION="1.9.0"
APPIMAGETOOL_URL="https://github.com/AppImage/appimagetool/releases/download/${APPIMAGETOOL_VERSION}/appimagetool-${ARCH}.AppImage"
# Static type-2 runtime so the produced AppImage runs WITHOUT libfuse2 on the
# host (gate (f): no FUSE2 assumption on Ubuntu 22.04 / Debian 12).
# Kept in the repo, not downloaded: upstream's only current build is
# `continuous`, which is rebuilt in place on every upstream commit, and its one
# dated tag (20251108) is an older build than the one we ship. This file is
# AppImage/type2-runtime `continuous` at fedfad51a (built 2026-10-19), the
# runtime inside v0.9.61 and v0.9.62. Moving it = replace the file + the SHA256.
RUNTIME_FILE="$REPO_ROOT/scripts/linux/appimage-runtime-${ARCH}"
APPIMAGETOOL_SHA256="46fdd785094c7f6e545b61afcfb0f3d98d8eab243f644b4b17698c01d06083d1"
RUNTIME_SHA256="617aa77314d57c8b8e4fae9c3f0b35af7b30d5529cb69e98f64f92510ed98a46"

log() { printf '\n=== %s ===\n' "$*"; }

require() {
    command -v "$1" >/dev/null 2>&1 || { echo "required tool not found: $1" >&2; exit 1; }
}

require uv
require curl

# --- version (single-sourced in fused_render/__init__.py, per MEMORY) --------
VERSION="$(sed -n 's/^__version__[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' \
    "$REPO_ROOT/fused_render/__init__.py")"
[ -n "$VERSION" ] || { echo "could not read __version__" >&2; exit 1; }
log "Building Fused Render (Linux AppImage) $VERSION"

mkdir -p "$BUILD_DIR" "$DIST_DIR"
rm -rf "$STAGE_DIR"
mkdir -p "$PYTHON_ROOT"

# --- wheel (hatch hook builds the React shell) -------------------------------
log "Building wheel"
export FUSED_RENDER_BRANCH=""
find "$DIST_DIR" -maxdepth 1 -name 'fused_render-*.whl' -delete 2>/dev/null || true
uv build --wheel --out-dir "$DIST_DIR" "$REPO_ROOT"
WHEEL="$(find "$DIST_DIR" -maxdepth 1 -name "fused_render-${VERSION}-*.whl" | head -n1)"
[ -n "$WHEEL" ] || { echo "wheel build did not produce fused-render $VERSION" >&2; exit 1; }

# --- relocatable CPython 3.12 (needs sci deps; py3.14 lacks duckdb/rasterio) --
log "Installing relocatable CPython 3.12"
PYTHON_CACHE="$BUILD_DIR/python-cache"
rm -rf "$PYTHON_CACHE"
uv python install 3.12 --install-dir "$PYTHON_CACHE" --no-bin --no-registry
RUNTIME_DIR="$(find "$PYTHON_CACHE" -maxdepth 1 -type d -name "cpython-3.12*-linux-*" | head -n1)"
[ -n "$RUNTIME_DIR" ] || { echo "uv did not install a CPython 3.12 Linux runtime" >&2; exit 1; }
rm -rf "$PYTHON_ROOT"
mv "$RUNTIME_DIR" "$PYTHON_ROOT"

BUNDLE_PYTHON="$PYTHON_ROOT/bin/python3"
[ -x "$BUNDLE_PYTHON" ] || { echo "staged Python runtime is incomplete" >&2; exit 1; }
rm -f "$PYTHON_ROOT/lib/python3.12/EXTERNALLY-MANAGED" 2>/dev/null || true

# --- desktop extra + DuckDB extensions ---------------------------------------
log "Installing wheel[bundled,fused,linux-desktop] at uv.lock's versions"
# -c: every shipped distribution is the version in uv.lock, the one CI tested,
# not whatever PyPI published since (the wheel's metadata carries only ranges).
# --locked refuses a lock that no longer matches pyproject.toml.
LOCK_CONSTRAINTS="$BUILD_DIR/locked-constraints.txt"
(cd "$REPO_ROOT" && uv export --locked --no-hashes --all-extras --all-groups --no-emit-project --quiet -o "$LOCK_CONSTRAINTS")
uv pip install --python "$BUNDLE_PYTHON" -c "$LOCK_CONSTRAINTS" "${WHEEL}[bundled,fused,linux-desktop]"

log "Pre-installing DuckDB extensions"
# Under bin/ (next to uv), because tools_dir — where the supervisor's
# child_environment points FUSED_RENDER_DUCKDB_EXTENSION_DIR — resolves to the
# interpreter's directory, which is $PYTHON_ROOT/bin on Linux (python3 lives in
# bin/), NOT $PYTHON_ROOT.
DUCKDB_EXTENSIONS="$PYTHON_ROOT/bin/duckdb_extensions"
mkdir -p "$DUCKDB_EXTENSIONS"
"$BUNDLE_PYTHON" -I -c \
    "import duckdb, sys; con = duckdb.connect(config=dict(extension_directory=sys.argv[1])); [con.install_extension(name) for name in sys.argv[2:]]" \
    "$DUCKDB_EXTENSIONS" httpfs excel spatial

# --- copy uv into the payload (next to python) -------------------------------
UV_BIN="$(command -v uv)"
cp "$UV_BIN" "$PYTHON_ROOT/bin/uv"

# --- prune dead weight (mirrors build_dmg.sh's D116/D118 pruning) ------------
# manylinux wheels ship native libs with full debug + local symbol tables that
# the macOS Mach-O wheels of the same libraries don't — the main
# reason the Linux payload dwarfed the other platforms. strip -S drops debug
# info, -x drops local symbols; globals stay so dlopen/linking is untouched.
# The macOS DMG strips the same way. Per-file `|| true`: `find` matches by
# extension and a stray non-ELF .so (e.g. a text stub) must not fail the build.
log "Stripping bundled native libraries"
require strip
find "$PYTHON_ROOT" -type f \( -name '*.so' -o -name '*.so.*' \) \
    -exec strip -S -x {} + 2>/dev/null || true

# Package test suites (numpy/pandas/pyarrow/... ship `tests` dirs full of
# fixtures) are never imported by the app or by user scripts — drop them, same
# as the DMG build. Only directories literally named `tests`/`test`.
find "$PYTHON_ROOT/lib/python3.12/site-packages" -type d \
    \( -name tests -o -name test \) -prune -exec rm -rf {} + 2>/dev/null || true

# Drop `ty` (Astral's type checker, ~27 MB): the `fused` wheel declares it as a
# runtime dependency, but nothing in fused_render imports it and the packaged
# app never type-checks — it's pure dead weight in the bundle. Remove both the
# console-script binary and the package. macOS can prune it the same way; keep this in sync if that lands there too.
rm -rf "$PYTHON_ROOT/bin/ty" \
    "$PYTHON_ROOT"/lib/python3.12/site-packages/ty \
    "$PYTHON_ROOT"/lib/python3.12/site-packages/ty-*.dist-info

find "$PYTHON_ROOT" -type d -name __pycache__ -prune -exec rm -rf {} + 2>/dev/null || true

# --- system libraries must NOT ride along ------------------------------------
# Native windows use the user's own WebKitGTK/GTK through PyGObject (compiled
# against the build machine's headers, linked to the user's libgirepository at
# run time). Bundling any of these would pin one distro's GTK stack onto every
# other and balloon the payload; so fail the build if a wheel ever drags them in.
# glib/gobject only warn: an unrelated wheel may legitimately vendor its own.
BUNDLED_GUI_LIBS="$(find "$PYTHON_ROOT" -type f \( -name 'libgtk*' -o -name 'libgdk*' \
    -o -name 'libwebkit*' -o -name 'libjavascriptcoregtk*' -o -name 'libgirepository*' \
    -o -name 'libgstreamer*' \) 2>/dev/null || true)"
if [ -n "$BUNDLED_GUI_LIBS" ]; then
    echo "system GUI libraries were bundled; they must come from the host:" >&2
    echo "$BUNDLED_GUI_LIBS" >&2
    exit 1
fi
if [ -n "$(find "$PYTHON_ROOT" -type f \( -name 'libglib-2*' -o -name 'libgobject-2*' \) 2>/dev/null || true)" ]; then
    echo "warning: a wheel vendors glib/gobject; native windows still use the system copy" >&2
fi

# --- smoke tests (supervisor + tray imports) ----------------------------------
log "Smoke tests"
# The Linux tray is StatusNotifierItem over D-Bus (dbus-fast), which imports
# without a display — so no headless-backend workaround is needed here.
"$BUNDLE_PYTHON" -I -c \
    "import duckdb, fused_render, fused_render.cli, fused_render.supervisor.core, fused_render.supervisor._linux.tree, fused_render.supervisor._linux.instance, fused_render.supervisor._linux.tray, fused_render.supervisor._linux.windows, fused_render.supervisor._linux.window_host, dbus_fast, gi; print('bundle imports ok')"
"$PYTHON_ROOT/bin/uv" --version
SMOKE_REQUEST="$(mktemp)"
SMOKE_PROBE="$(mktemp --suffix=.py)"
trap 'rm -f "$SMOKE_REQUEST" "$SMOKE_PROBE"' EXIT
printf 'import duckdb\ndef main():\n    return {"value": duckdb.sql("select 42").fetchone()[0]}\n' > "$SMOKE_PROBE"
printf '{"path": "%s", "params": {}}' "$SMOKE_PROBE" > "$SMOKE_REQUEST"
CHILD="$PYTHON_ROOT/lib/python3.12/site-packages/fused_render/_child.py"
OUTPUT="$("$BUNDLE_PYTHON" "$CHILD" < "$SMOKE_REQUEST")"
case "$OUTPUT" in
    *'"value"'*42*) : ;;
    *) echo "staged _child.py smoke test failed: $OUTPUT" >&2; exit 1 ;;
esac

# --- AppDir assembly ---------------------------------------------------------
log "Assembling AppDir"
install -m 0755 "$REPO_ROOT/scripts/linux/AppRun" "$STAGE_DIR/AppRun"

# Icon: derive a PNG from the shipping .ico (pillow is in [bundled]); place it
# both at the AppDir root (appimagetool requirement) and in the icon theme dir.
ICON_DIR="$STAGE_DIR/usr/share/icons/hicolor/256x256/apps"
mkdir -p "$ICON_DIR"
"$BUNDLE_PYTHON" -I -c \
    "from PIL import Image; import sys; Image.open(sys.argv[1]).convert('RGBA').resize((256, 256)).save(sys.argv[2])" \
    "$REPO_ROOT/fused_render/assets/fused-render.ico" "$ICON_DIR/fused-render.png"
cp "$ICON_DIR/fused-render.png" "$STAGE_DIR/fused-render.png"

# .desktop with the MimeType list generated from the shared association table.
MIMETYPE="$("$BUNDLE_PYTHON" -I "$REPO_ROOT/scripts/file_associations.py" mime-types)"
APPS_DIR="$STAGE_DIR/usr/share/applications"
mkdir -p "$APPS_DIR"
sed "s|@MIMETYPE@|${MIMETYPE}|" "$REPO_ROOT/scripts/linux/fused-render.desktop.in" \
    > "$APPS_DIR/fused-render.desktop"
cp "$APPS_DIR/fused-render.desktop" "$STAGE_DIR/fused-render.desktop"

# Custom freedesktop MIME package so "Open with" works for extensions with no
# standard shared-mime-info type — same shared association table.
MIME_DIR="$STAGE_DIR/usr/share/mime/packages"
mkdir -p "$MIME_DIR"
"$BUNDLE_PYTHON" -I "$REPO_ROOT/scripts/file_associations.py" mime-xml \
    "$MIME_DIR/fused-render.xml"

# --- package with appimagetool (pinned, static runtime → no libfuse2) --------
log "Packaging AppImage"
TOOLS_DIR="$BUILD_DIR/tools"
mkdir -p "$TOOLS_DIR"
APPIMAGETOOL="$TOOLS_DIR/appimagetool-${APPIMAGETOOL_VERSION}-${ARCH}.AppImage"
[ -f "$APPIMAGETOOL" ] || curl -fsSL "$APPIMAGETOOL_URL" -o "$APPIMAGETOOL"
printf '%s  %s\n' "$APPIMAGETOOL_SHA256" "$APPIMAGETOOL" "$RUNTIME_SHA256" "$RUNTIME_FILE" | sha256sum -c -
chmod +x "$APPIMAGETOOL"

OUTPUT_APPIMAGE="$DIST_DIR/FusedRender-${VERSION}-${ARCH}.AppImage"
rm -f "$OUTPUT_APPIMAGE"
# --appimage-extract-and-run avoids needing libfuse2 to RUN appimagetool itself
# in CI; --runtime-file embeds the static type-2 runtime in the OUTPUT.
# Compression: appimagetool's bundled mksquashfs only supports zstd (no xz), so
# push zstd to its max level (22, vs the level-15 default) for real releases.
# We deliberately keep the DEFAULT squashfs block size (128 KiB): raising it
# (e.g. -b 1M) shaves ~30 MB more but amplifies random-read latency at every
# launch — this payload is a large Python tree read as many small files at
# import time, and appimagetool 1.9.0 returned to the default block size
# precisely to avoid that startup regression. The level bump costs nothing at
# decompress time (zstd decode speed is ~independent of level), so it's a free
# ~33 MB with no runtime penalty for anyone who downloads the artifact.
# Compressing this (numpy/pandas/pyarrow/duckdb/...-sized) payload at
# level 22 takes minutes of CPU time, which only pays for itself when the
# result is actually shipped — the CI smoke build (test.yml) throws its
# AppImage away immediately, so it overrides this to a fast level via the env
# var below instead of eating that cost on every PR.
COMPRESSION_LEVEL="${FUSED_RENDER_APPIMAGE_COMPRESSION_LEVEL:-22}"
ARCH="$ARCH" "$APPIMAGETOOL" --appimage-extract-and-run \
    --comp zstd \
    --mksquashfs-opt -Xcompression-level --mksquashfs-opt "$COMPRESSION_LEVEL" \
    --runtime-file "$RUNTIME_FILE" "$STAGE_DIR" "$OUTPUT_APPIMAGE"
[ -f "$OUTPUT_APPIMAGE" ] || { echo "appimagetool did not produce $OUTPUT_APPIMAGE" >&2; exit 1; }
chmod +x "$OUTPUT_APPIMAGE"
log "AppImage: $OUTPUT_APPIMAGE"
