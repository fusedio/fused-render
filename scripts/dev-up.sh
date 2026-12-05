#!/usr/bin/env bash
set -euo pipefail
log="${1:?usage: scripts/dev-up.sh /abs/path/dev.log [dev.sh args...]}"
shift
cd "$(dirname "$0")/.."
nohup scripts/dev.sh --no-browser "$@" >"$log" 2>&1 &
pid=$!
until grep -qE '==> (ready|NOT ready):' "$log"; do
  if ! kill -0 "$pid" 2>/dev/null; then
    tail -n 30 "$log"
    exit 1
  fi
  sleep 2
done
grep -E '==> (dev port|ready|NOT ready)' "$log"
grep -q '==> ready:' "$log"
