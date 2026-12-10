# fused-render

## E2E scenario tests

`e2e/` holds agent-driven end-to-end scenarios (e2e.com) that walk the real app
in a browser. When you change UI or server behaviour that a scenario drives,
keep them green in the same PR:

1. `cd e2e && npx e2e run --strict-cache` — every step must replay from its
   recording.
2. If a step is stale or a test fails because the UI changed on purpose,
   re-record with `npx e2e run`, check it passes, re-run `--strict-cache`, and
   commit the changed files in `e2e/.e2e/cache/`.
3. A new user-facing feature gets a scenario. Read `e2e/CLAUDE.md` and the
   `e2e` skill before writing one.

CI never records and runs these only on release (report-only), so a stale
recording is otherwise caught after merge.
