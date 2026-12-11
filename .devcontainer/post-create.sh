#!/bin/bash
# Bootstraps the same things scripts/dev.sh and the test suites need:
# a Python 3.12 .venv with [dev,bundled,fused], the frontend deps, the built
# React shell (create_app() refuses to start without it), and bun for
# `npm test`. Idempotent: safe to run again after a rebuild.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/bin:$PATH"

command -v uv >/dev/null || pip install -q --user uv
uv venv --allow-existing --python 3.12 .venv
uv pip install --python .venv/bin/python -e ".[dev,bundled,fused]"

command -v bun >/dev/null || npm install -g --no-audit --no-fund bun@1.4.4

cd frontend
npm install --no-audit --no-fund
npm run build
cd ..

# Claude Code (for `claude remote-control`) plus headless Chromium + Playwright,
# so an agent attached to this codespace can drive the same 127.0.0.1:8777
# server you use.
npm install -g --no-audit --no-fund playwright @anthropic-ai/claude-code
sudo env PATH="$PATH" "$(npm root -g)/playwright/cli.js" install-deps chromium >/dev/null
playwright install chromium

mkdir -p "${FUSED_RENDER_DIR:-/workspaces/Fused}"
echo "==> fused-render dev box ready. The server starts on its own (.devcontainer/start-server.sh)."
