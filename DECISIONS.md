# Builder decisions: private secret card (remove before merge)

## Decisions
- Secrets dir: `$XDG_RUNTIME_DIR/fused-render/secrets` (0700), else `<dirname(RUNS)>/secrets` inside the existing per-user private temp root (`fused_render_claude-<euid>`, via `_require_private`) rather than `/tmp` directly.
- The permission-server request is written with `tool: "request_secret"` and `kind: "secret"`; the frontend routes on the tool name (like `OpenCanvas`).
- The decline wire value is `secret_decline`; the server treats any non-`secret_save` decision on a secret card as a deny. A plain allow on a secret card is also a deny.
- The router's call log (`enrich_run`) records params by default, so `secret` is dropped there (test: `test_a_secret_answer_reaches_the_handler_but_not_the_call_log`).
- The frontend sends a secret straight to the agent's decide door and skips the project queue (`/api/tasks/queue/decide`), which would have to hold the value. A secret card's run is blocked on it, so nothing is lost.
- Cleanup: per-run `secrets.list` (paths only) swept when the run is seen ended (`_poll`) and on Stop, plus a 15-minute mtime TTL sweep on each save. No server-start sweep (a crashed server leaves files until the next save's TTL sweep; they live on tmpfs under 0700).
- Task board: a pending secret ask reads "Needs <label>" (reason not shown), via `_tool_detail` / `_attention_of`.
- Frontend logic file is `secret-card-state.ts`, not `secretCard.ts`: a name differing from `SecretCard.tsx` only by case breaks on case-insensitive filesystems.
- The shared `Input` does not forward a ref (React 18), so the card finds its field through a wrapper ref for focus and caret restore.
- Prompt note and allowlist entry are Claude-only; breakouts get neither. Other hosts run `--no-approve`, which drops the tool.

## Deviations / dead ends
- The last server-side test (task-board line) was written alongside the fix, not watched failing first.
- Roster-pinning tests (app_state, canvas_shot, s3_tools, terminal_tools, copilot, gemini) were updated to include `request_secret`.

## Pre-existing failures (not mine)
- With `FUSED_RENDER_FUSED_CLI_DIR` set in this session, `Bash(fused:*)` is added to the allowlist, failing several tests; I ran with that var unset.
- `tests/test_agent_backend.py`: 5 failures (copilot/codex/gemini/opencode spawn-env, poll context) fail identically on the base commit.

## E2E
An e2e scenario is warranted (a user-facing card with its own flow) but none was recorded; it needs a live `claude` run that calls `request_secret`.

## Not observed
The card was not seen in a browser; it is covered by react-test-renderer tests and `tsc` only.
