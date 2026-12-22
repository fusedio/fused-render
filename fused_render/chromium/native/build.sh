#!/usr/bin/env bash
# Build the Chromium engine for one architecture:
#
#   fused_render/chromium/native/build.sh [arm64|x86_64] [OUT_DIR]
#
# 1. reads which CEF binary distribution (minimal) to use from ../manifest.json
#    (cef_source.py: `cef_download` = a named https URL + SHA-256, D1761, else
#    `cef_version` + `cef_sha1` = the official cef-builds.spotifycdn.com),
# 2. fetches it and refuses a file whose checksum differs from the manifest's,
# 3. builds FusedChromium.framework and the helper with CMake,
# 4. assembles OUT_DIR/FusedChromium/ — the framework, the CEF framework,
#    the five helper app bundles CEF expects, engine.json — and ad-hoc signs
#    it so it runs locally. scripts/build_dmg.sh (step 4e-bis) runs this, seats
#    the output in the app bundle and signs it with the Developer ID (D1415);
#    a dev checkout points FUSED_RENDER_CHROMIUM_ENGINE_DIR at the output.
#
# Needs: macOS, Xcode command line tools, cmake ≥ 3.21, python3, curl.
# The CEF download is ~200 MB; FUSED_RENDER_CEF_CACHE keeps it between runs.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ARCH="${1:-$(uname -m)}"
OUT_DIR="${2:-$HERE/out}"
case "$ARCH" in
  arm64|x86_64) ;;
  *) echo "FATAL: arch must be arm64 or x86_64, got $ARCH" >&2; exit 1 ;;
esac
if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "FATAL: the engine only builds on macOS" >&2
  exit 1
fi

CEF_VERSION="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["cef_version"])' "$HERE/../manifest.json")"
# DIST URL ALGO DIGEST, or exit 2 when the manifest pins nothing for $ARCH.
set +e
SOURCE="$(python3 "$HERE/cef_source.py" "$HERE/../manifest.json" "$ARCH")"
rc=$?
set -e
if [[ $rc -eq 2 ]]; then
  echo "FATAL: manifest.json pins no CEF for $ARCH (cef_download or cef_sha1)" >&2
  exit 1
elif [[ $rc -ne 0 ]]; then
  exit 1
fi
read -r DIST DIST_URL CEF_ALGO CEF_DIGEST <<<"$SOURCE"
# The engine's version is the app's: one build, one version.
ENGINE_VERSION="$(sed -nE 's/^__version__ = "([^"]+)"/\1/p' "$HERE/../../__init__.py")"
# A named download may carry the same file name as the CDN's tarball of the
# same CEF version (another build of it): its cache entry is keyed by digest
# too, so the two never stand in for each other.
CACHE_KEY="$DIST"
[[ "$CEF_ALGO" == "sha1" ]] || CACHE_KEY="$DIST-${CEF_DIGEST:0:12}"
CACHE="${FUSED_RENDER_CEF_CACHE:-$HERE/.cef-cache}"
BUILD="$HERE/build-$ARCH"
mkdir -p "$CACHE" "$BUILD" "$OUT_DIR"

echo "==> engine ${ENGINE_VERSION:-dev} / CEF $CEF_VERSION / $ARCH"
# The tarball is verified against the manifest's digest on EVERY run (a CI
# cache is keyed by manifest, but a bad entry would otherwise be reused), and
# the extracted tree counts only with a marker naming the verified digest:
# an extraction that died halfway is redone, into a temp dir renamed into
# place.
TARBALL="$CACHE/$CACHE_KEY.tar.bz2"
if [[ ! -f "$TARBALL" ]]; then
  echo "==> fetching $DIST_URL"
  # To a temp name, renamed only when curl succeeds: a partial file under
  # the final name would skip the fetch next time and fail the checksum.
  rm -f "$TARBALL.part"
  curl -fL --proto '=https' --proto-redir '=https' --retry 3 -o "$TARBALL.part" "$DIST_URL"
  mv "$TARBALL.part" "$TARBALL"
fi
ACTUAL="$(shasum -a "${CEF_ALGO#sha}" "$TARBALL" | cut -d' ' -f1)"
if [[ "$ACTUAL" != "$CEF_DIGEST" ]]; then
  rm -f "$TARBALL"
  echo "FATAL: $DIST.tar.bz2 $CEF_ALGO $ACTUAL != manifest $CEF_DIGEST (removed; rerun to refetch)" >&2
  exit 1
fi
MARKER="$CACHE/$CACHE_KEY/.verified-$CEF_ALGO"
if [[ ! -f "$MARKER" || "$(cat "$MARKER")" != "$CEF_DIGEST" ]]; then
  echo "==> extracting $DIST"
  rm -rf "$CACHE/$CACHE_KEY" "$CACHE/.extract-$CACHE_KEY"
  mkdir -p "$CACHE/.extract-$CACHE_KEY"
  tar -xjf "$TARBALL" -C "$CACHE/.extract-$CACHE_KEY"
  [[ -d "$CACHE/.extract-$CACHE_KEY/$DIST" ]] || {
    echo "FATAL: $DIST.tar.bz2 has no top-level $DIST/" >&2; exit 1; }
  mv "$CACHE/.extract-$CACHE_KEY/$DIST" "$CACHE/$CACHE_KEY"
  rm -rf "$CACHE/.extract-$CACHE_KEY"
  printf '%s' "$CEF_DIGEST" > "$MARKER"
fi
CEF_ROOT="$CACHE/$CACHE_KEY"

echo "==> cmake"
cmake -S "$HERE" -B "$BUILD" \
  -DCEF_ROOT="$CEF_ROOT" \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_OSX_ARCHITECTURES="$ARCH" \
  -DFR_ENGINE_VERSION="${ENGINE_VERSION:-0}" \
  -DPROJECT_ARCH="$ARCH"
cmake --build "$BUILD" --config Release -j "$(sysctl -n hw.ncpu)"

# ---- assemble ---------------------------------------------------------------------
STAGE="$OUT_DIR/FusedChromium"
rm -rf "$STAGE"
mkdir -p "$STAGE"
FW_BUILT="$(find "$BUILD" -name 'FusedChromium.framework' -type d -maxdepth 3 | head -1)"
HELPER_BUILT="$(find "$BUILD" -name 'Fused Render Helper.app' -type d -maxdepth 3 | head -1)"
[[ -d "$FW_BUILT" ]] || { echo "FATAL: FusedChromium.framework not built" >&2; exit 1; }
[[ -d "$HELPER_BUILT" ]] || { echo "FATAL: Fused Render Helper.app not built" >&2; exit 1; }
cp -R "$FW_BUILT" "$STAGE/"
# The distribution ships the CEF framework FLAT (no Versions/); codesign on
# Xcode 26 wants the versioned layout, so it is rebuilt here the way CEF's
# own COPY_MAC_FRAMEWORK cmake macro does: everything under Versions/A,
# Current -> A, and top-level symlinks to the binary, Libraries, Resources.
CEF_FW="$STAGE/Chromium Embedded Framework.framework"
if [[ -d "$CEF_ROOT/Release/Chromium Embedded Framework.framework/Versions" ]]; then
  ditto "$CEF_ROOT/Release/Chromium Embedded Framework.framework" "$CEF_FW"  # versioned upstream
else
  mkdir -p "$CEF_FW/Versions/A"
  ditto "$CEF_ROOT/Release/Chromium Embedded Framework.framework" "$CEF_FW/Versions/A"
  (cd "$CEF_FW/Versions" && ln -s A Current)
  for entry in "Chromium Embedded Framework" Libraries Resources; do
    if [[ -e "$CEF_FW/Versions/A/$entry" ]]; then
      (cd "$CEF_FW" && ln -s "Versions/Current/$entry" "$entry")
    fi
  done
fi
# The helper and its four variants (GPU, Renderer, Plugin, Alerts): CEF finds
# them by name next to the main helper, each with its own bundle id suffix.
cp -R "$HELPER_BUILT" "$STAGE/Fused Render Helper.app"
for variant in GPU Renderer Plugin Alerts; do
  name="Fused Render Helper ($variant)"
  app="$STAGE/$name.app"
  cp -R "$HELPER_BUILT" "$app"
  mv "$app/Contents/MacOS/Fused Render Helper" "$app/Contents/MacOS/$name"
  suffix="$(echo "$variant" | tr '[:upper:]' '[:lower:]')"
  /usr/libexec/PlistBuddy -c "Set :CFBundleExecutable $name" \
    -c "Set :CFBundleName $name" -c "Set :CFBundleDisplayName $name" \
    -c "Set :CFBundleIdentifier io.fused.render.chromium.helper.$suffix" \
    "$app/Contents/Info.plist"
done
cat > "$STAGE/engine.json" <<EOF2
{"cef_version": "$CEF_VERSION", "arch": "$ARCH", "app_version": "${ENGINE_VERSION:-}"}
EOF2

# ---- sign (ad hoc) --------------------------------------------------------------------
# Enough to run from a dev checkout (the app's hardened runtime disables
# library validation, and on Apple silicon an ad-hoc signature runs). The
# release signature — Developer ID, hardened runtime, timestamp, Chromium's
# helper entitlements — is build_dmg.sh step 5's, applied inside out over
# the whole engine once it sits in the bundle.
echo "==> signing (ad hoc)"
while IFS= read -r -d '' lib; do codesign --force -s - "$lib"; done < <(
  find "$CEF_FW/Versions/A/Libraries" -type f -name '*.dylib' -print0 2>/dev/null)
codesign --force -s - "$CEF_FW"
codesign --force -s - "$STAGE/FusedChromium.framework"
for app in "$STAGE"/*.app; do codesign --force -s - "$app"; done
codesign --verify --strict "$STAGE/FusedChromium.framework"
echo "==> $STAGE"
