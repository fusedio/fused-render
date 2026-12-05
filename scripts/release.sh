#!/usr/bin/env bash
set -euo pipefail
v="${1:?usage: scripts/release.sh X.Y.Z [--dry-run]}"
dry="${2:-}"
[[ "$v" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "not X.Y.Z: $v" >&2; exit 2; }
cd "$(dirname "$0")/.."
run() { echo "+ $*"; [ "$dry" = --dry-run ] || "$@"; }
init=fused_render/__init__.py
cur() { sed -nE 's/^__version__ = "([^"]+)".*/\1/p' "$init"; }

run git switch main
run git pull --ff-only origin main
[ -z "$(git status --porcelain)" ] || { echo "working tree not clean" >&2; exit 1; }
git rev-parse -q --verify "refs/tags/v$v" >/dev/null && { echo "tag v$v exists" >&2; exit 1; }
last="$(git describe --tags --abbrev=0 --match 'v*')"
if ! git diff --quiet "$last" HEAD -- fused_render/ai/catalog.py fused_render/ai/runners/formats.py; then
  run python3 scripts/build_model_mirror.py --check https://render.fused.io/mirror
fi

run git switch -c "bump-$v"
run sed -i.bak -E "s/^__version__ = \"[^\"]+\"/__version__ = \"$v\"/" "$init"
run rm -f "$init.bak"
run git commit -am "Bump version to $v"
run git push -u origin HEAD
url="$(run gh pr create --title "Bump version to $v" --body "Bump version to $v." | tail -n 1)"
run gh pr merge "$url" --squash --auto
until [ "$dry" = --dry-run ] || [ "$(gh pr view "$url" --json state -q .state)" = MERGED ]; do sleep 20; done

run git switch main
run git pull --ff-only origin main
[ "$dry" = --dry-run ] || [ "$(cur)" = "$v" ] || { echo "__version__ is $(cur), not $v" >&2; exit 1; }
run git tag -a "v$v" -m "v$v"
run git push origin "v$v"
run gh run list --workflow=release.yml --limit 3
run git branch -D "bump-$v"
run git push origin --delete "bump-$v"
