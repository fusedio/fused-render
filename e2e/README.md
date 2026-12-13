# Scenario tests

Browser tests for the fused-render shell, written with [e2e](https://e2e.com). A
test mixes plain locator steps with `agent.act('…')` goals. The first run of a
goal asks a model to do it and records the clicks in `.e2e/cache/`. Later runs
replay the recording with no model. When the UI moves and a recording no longer
fits, a local run hands the step back to the model, which finds the new way and
records it again.

## Run

The suite starts the app from this checkout, so build it first (Python env and
`cd frontend && npm install && npm run build`; see
[CONTRIBUTING.md](../CONTRIBUTING.md#building-from-source)).

```sh
cd e2e
npm ci
npx @e2e-dev/web install chromium     # once
npm test                                # records missing steps, replays the rest
npm run test:strict                     # replay only: fails on any stale recording
```

The config starts `python -m fused_render.cli serve` from the repo's `.venv`
(override with `E2E_PYTHON`) on a free port, with a new empty home, workspace
and Claude config each run. The app log is in `.e2e/logs/app.log`; a failed
test's trace is in `.e2e/results/<test>/trace.md`.

## When CI runs it

Only on release: `release.yml`'s test gate runs `test.yml` with `full: true`,
and the `e2e` job runs on full runs only (also `gh workflow run test.yml
--ref <branch>` by hand). It does not run on PRs or pushes to main, and it is
report-only: a failure does not block the release. The release's Slack
message carries its result (`E2E tests: 12 passed (12)`, linked to the job).

## Two models

| | Locally | CI |
| --- | --- | --- |
| The test agent: runs `agent.act` goals without a recording, and every `agent.assert` / `waitFor` / `extract` | Claude Code, Sonnet at xhigh effort, on your own Claude login | DeepSeek V4.1 Flash with high reasoning, on OpenRouter (`OPENROUTER_API_KEY`) |
| The app's own task agent: the `claude` CLI that runs a task | Haiku at Low effort | Haiku at Low effort |

The app's Claude reads its defaults from the run's own `CLAUDE_CONFIG_DIR`, so
its settings stay apart from yours. It signs in with, in order:
`ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` from `e2e/.env.local` or the
environment (CI uses the secret), then, locally, the access token of your own
Claude Code login (the macOS Keychain, else `.credentials.json` under
`$CLAUDE_CONFIG_DIR` or `~/.claude`). So if `claude` works in your terminal,
the tests tagged `claude` run with nothing else to set up. That token lasts a
few hours and `claude` refreshes it each time it runs; when none can be read,
or it expires within the hour, the run says so and those tests skip.

### Scripted Claude for exact transcript shapes

Most chat tests use the real CLI on Haiku. A few bugs need a shape real Claude
cannot produce on demand: a usage-limit result, a turn flagged by auto mode, a
specific question card, a turn held open for a message sent mid-run. For those,
`fake-claude/claude` stands in for the CLI: a test scripts the folder its chat
runs in (`fakeClaude.script(folder, turns)` in `tests/chat-helpers.ts`), and
every run in an unscripted folder goes straight to the real `claude`. The step
format is in the header of `fake-claude/claude`. `E2E_FAKE_CLAUDE=0` leaves it
out.

## The recordings are committed

`.e2e/cache/` is in git. CI replays it read-only and never writes it. If you
change a test or the UI it drives:

1. Run `npm test`. Changed steps go to the model and are recorded again.
2. Run `npm run test:strict`. Every step must replay.
3. Commit the test and the changed `.e2e/cache/` files together.

A stale recording in CI does not fail the step: the CI model does it live, the
test still checks the outcome, and the run summary counts the step as a cache
miss. Re-record to bring it back to zero model calls.

## Writing a test

Read [`.claude/skills/e2e/SKILL.md`](../.claude/skills/e2e/SKILL.md) and
[`CLAUDE.md`](CLAUDE.md) (the rules specific to this app: the tab iframe,
stable names, API seeding).
