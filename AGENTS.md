# fused-render

Local web app: Python 3.12 server in `fused_render/`, React shell in `frontend/`, pytest suite in `tests/`.

- Start the dev server only with `scripts/dev-up.sh /abs/path/dev.log` (it returns once the server answers, with its port) and stop it with `scripts/dev.sh --cleanup`; other checkouts on this machine run their own.
- Tests: `uv venv --python 3.12 .venv && uv pip install -e ".[dev]"`, then `.venv/bin/python -m pytest -n 0 tests/<file>.py` for the files your change touches; CI runs the rest. Frontend: `cd frontend && bun test <file>` and `npx tsc --noEmit`.
- A test waits for the exact state it asserts, signalled by the code that produces it, never for a sleep, a stopwatch or an earlier event. Fix a flaky test by removing its race, not with skip, rerun or a longer timeout, and prove it with `scripts/stress-test.sh <test id>`.
- Release with `scripts/release.sh X.Y.Z`. PyPI never takes a version twice, so a broken release ships as the next patch.
