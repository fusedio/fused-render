#!/bin/bash
# Starts scripts/dev.sh on port 8777 in the background and returns, so the
# server is up whenever the codespace is. Log: /tmp/fused-render-dev.log.
# Restart: run this again (dev.sh reaps its own previous tree).
# Stop:    scripts/dev.sh --cleanup
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/bin:$PATH"
setsid nohup scripts/dev.sh --no-browser --port 8777 > /tmp/fused-render-dev.log 2>&1 &
echo "==> fused-render starting on 127.0.0.1:8777 (log: /tmp/fused-render-dev.log)"
