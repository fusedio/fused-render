#!/usr/bin/env bash
# Package a built Chromium engine as a downloadable archive (D1762):
#
#   scripts/package_engine.sh ENGINE_DIR ENGINE_ID OUT_DIR [--url URL]
#
# ENGINE_DIR is a `fused_render/chromium/native/build.sh` output (the
# `FusedChromium/` folder with engine.json), already signed for release
# (Developer ID, the same Team ID as the app: the app refuses an engine
# signed by anyone else, `chromium.engine_fetch.check_signatures`).
#
# Writes OUT_DIR/<id>-<cef_version>.tar.xz and, beside it, a .json with the
# manifest entry for `fused_render/chromium/manifest.json` → `engines`
# (id, cef_version, arch, min_macos, url, sha256, size). min_macos is read
# from the engine's own Info.plist (LSMinimumSystemVersion), never typed by
# hand; max_macos is left for the person editing the manifest.
#
# The archive holds `FusedChromium/` at its root (the app looks for exactly
# that). Uploading it (a release asset) is a separate, manual step: this
# script uploads nothing.
set -euo pipefail

if [[ $# -lt 3 ]]; then
  sed -n '2,20p' "$0" >&2
  exit 2
fi
ENGINE_DIR="${1%/}"; ENGINE_ID="$2"; OUT_DIR="$3"; shift 3
URL=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --url) URL="$2"; shift 2 ;;
    *) echo "FATAL: unknown option $1" >&2; exit 2 ;;
  esac
done
if [[ ! "$ENGINE_ID" =~ ^[a-z0-9][a-z0-9._-]{0,40}$ ]]; then
  echo "FATAL: engine id must match ^[a-z0-9][a-z0-9._-]{0,40}$" >&2
  exit 1
fi
for need in "$ENGINE_DIR/engine.json" "$ENGINE_DIR/FusedChromium.framework" \
            "$ENGINE_DIR/Chromium Embedded Framework.framework"; do
  [[ -e "$need" ]] || { echo "FATAL: $need is missing (not a build.sh output?)" >&2; exit 1; }
done

read -r CEF_VERSION ARCH < <(python3 - "$ENGINE_DIR/engine.json" <<'PYEOF'
import json, sys
info = json.load(open(sys.argv[1]))
print(info["cef_version"], info["arch"])
PYEOF
)
MIN_MACOS="$(/usr/libexec/PlistBuddy -c 'Print :LSMinimumSystemVersion' \
  "$ENGINE_DIR/FusedChromium.framework/Resources/Info.plist" 2>/dev/null || true)"
if [[ -z "$MIN_MACOS" ]]; then
  echo "FATAL: no LSMinimumSystemVersion in the engine's framework Info.plist" >&2
  exit 1
fi

# Signed for release? An ad-hoc engine still packages (a dev archive for a
# local test server) but says so loudly: a signed app refuses it.
TEAM=""
for b in "$ENGINE_DIR"/*.framework "$ENGINE_DIR"/*.app; do
  codesign --verify --strict "$b" || { echo "FATAL: $b has no valid signature" >&2; exit 1; }
  t="$(codesign -dv --verbose=2 "$b" 2>&1 | sed -n 's/^TeamIdentifier=//p')"
  if [[ -z "$t" || "$t" == "not set" ]]; then
    echo "WARNING: $(basename "$b") is ad-hoc signed; a signed app will refuse this engine" >&2
  elif [[ -n "$TEAM" && "$t" != "$TEAM" ]]; then
    echo "FATAL: mixed Team IDs in the engine ($TEAM, $t)" >&2
    exit 1
  else
    TEAM="$t"
  fi
done

NAME="${ENGINE_ID}-${CEF_VERSION}"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
DEST="$STAGE/FusedChromium"
# ditto keeps the frameworks' symlinks and the signatures as they are.
ditto "$ENGINE_DIR" "$DEST"

mkdir -p "$OUT_DIR"
ARCHIVE="$OUT_DIR/$NAME.tar.xz"
# No AppleDouble `._*` files or extended attributes: an extra file inside a
# signed bundle breaks its seal.
COPYFILE_DISABLE=1 tar --no-mac-metadata --no-xattrs -C "$STAGE" -cJf "$ARCHIVE" .
SHA256="$(shasum -a 256 "$ARCHIVE" | awk '{print $1}')"
SIZE="$(stat -f%z "$ARCHIVE")"

python3 - "$OUT_DIR/$NAME.json" <<PYEOF
import json, sys
entry = {"id": "$ENGINE_ID", "cef_version": "$CEF_VERSION", "arch": "$ARCH",
         "min_macos": "$MIN_MACOS", "max_macos": None,
         "url": "$URL" or None, "sha256": "$SHA256", "size": int("$SIZE")}
json.dump(entry, open(sys.argv[1], "w"), indent=2)
print(json.dumps(entry, indent=2))
PYEOF
echo "==> $ARCHIVE ($SIZE bytes, Team ID ${TEAM:-none})"
