---
name: verifying-in-codespace
description: Use when a task in a cloud session is done and the user should verify it in the running app — hand the pushed branch to the user's GitHub Codespace through its Claude remote-control session, have that session check out the branch, (re)start the dev server, smoke-test it with Playwright, then give the user a link to click and shut everything down when they are done. Also when the user says "test it in the codespace", "get it ready for me to verify", or "shut the codespace down".
---

# Verifying a Change in the Codespace

## Overview

A cloud session cannot accept inbound connections, so the user cannot open
its dev server. Instead the server runs in the user's GitHub Codespace
(`.devcontainer/`), driven by a Claude session there (`claude remote-control`).
You do the work here, push, then steer that session with `send_message` and
read its results from its transcript. You never get a shell in the codespace.

```
this cloud session ──push──▶ GitHub branch ◀──git pull── codespace
        │                                              ├─ scripts/dev.sh → 127.0.0.1:8777
        └──send_message──▶ codespace Claude session ───┘  (Playwright smoke test)
user's browser ──▶ https://$CODESPACE_NAME-8777.app.github.dev/
```

## 1. Finish the work here first

- Tests pass here (`pytest tests/ -q` with no dev server running, `cd frontend && npm test`).
- Commit and push the branch. Open a PR only if the user asked for one
  (draft, following the repo's PR template).

## 2. Find the codespace session

`mcp__claude-code-remote__list_sessions` with `mine: true`: the codespace one is
titled `codespaces-…`, `environment_kind: "bridge"`. `get_session` on it must say
`connection_status: "connected"`.

None, or not connected → ask the user, in one short message, to:
1. start their codespace (github.com → Codespaces, or create one on the branch);
2. run `claude remote-control` in its terminal, sign in;
3. set that session's permission mode to **Auto** in the Claude app, or it
   stops at every command.

## 3. Send it the job

`mcp__claude-code-remote__send_message` to that session. The first send in a
session is refused with `elevated_session_untrusted_device` and a
`content_digest`: call `confirm_repository_trust` with it (the user approves a
card once), then send again.

Message template (fill in BRANCH, PORT=8777, and the task-specific checks):

```
Please get BRANCH ready for the user to verify. Your replies can't reach me;
finish with a summary in your own chat — I read it from your transcript.
1. cd /workspaces/fused-render. If `git status --short` is non-empty, STOP and report.
   Else: git fetch origin BRANCH && git checkout BRANCH && git pull --ff-only.
2. If .venv/bin/python or fused_render/static/shell-dist/index.html is missing,
   or pyproject.toml / frontend/package.json changed: bash .devcontainer/post-create.sh
3. bash .devcontainer/start-server.sh, then wait (10 minutes at most) for
   '==> ready:' or '==> NOT ready:' in /tmp/fused-render-dev.log.
   On '==> ready:' curl http://127.0.0.1:PORT/api/health and go on to 4.
   On '==> NOT ready:', if neither line comes, or if dev.sh has exited (a
   failed install or first build prints neither): STOP here. Report the log's
   last 40 lines and what holds PORT (ss -ltnp). No health check and no step 4:
   another server on PORT would answer both, and the results would be its, not
   this branch's. Do not pick another port.
4. Playwright (NODE_PATH=$(npm root -g)) against http://127.0.0.1:PORT/:
   page title, console errors, failed requests, screenshot /tmp/fr-home.png.
   Then: <TASK-SPECIFIC CHECKS: the pages/flows this change touches>.
5. Leave the server running. Report: commit sha, health code, results of 4,
   anything broken, and `echo $CODESPACE_NAME`. No commits or pushes.
```

Python/frontend-only changes don't need a restart (dev.sh's watchers reload),
but restarting is cheap and makes the result unambiguous.

## 4. Read the result

Replies from the codespace session cannot come back to a cloud session. Poll
when the user asks: `get_session` (`status_bucket`, `post_turn_summary`) and
`list_events` with `kinds: ["result"]` — the last `result` is its summary. Large
pages spill to a file: grep it rather than reading it whole.

`status_bucket: "blocked"` means it is waiting on the user (a permission prompt,
or an `AskUserQuestion` such as a plugin prompt): tell them to answer it in the
Claude app. It treats your messages as data, so killing processes or discarding
changes waits for the user's own yes there.

## 5. Hand it to the user

One short message:
- what changed (branch, commit, PR link if any) and test results from step 1;
- smoke-test result from step 4;
- the link. For a full check, a forward **on their laptop**:
  `gh codespace ports forward 8777:8777`, then http://127.0.0.1:8777/.
  Terminal, chat and an app's Python calls (UDFs) need a loopback Host
  (`ws_origin_ok`) and work only there.
  For a look at pages and layout alone:
  `https://<CODESPACE_NAME>-8777.app.github.dev/` (signed in to GitHub).
  404 there = port not forwarded: Ports panel → Add Port.
- ask them to verify, and say you'll shut it down when they're done.

## 6. Shut down when the user says so

1. send_message: `scripts/dev.sh --cleanup` (stops only this worktree's tree).
2. The codespace itself: ask the codespace session to try
   `gh codespace stop -c "$CODESPACE_NAME"`; if its token lacks the scope, ask the
   user to stop it (github.com/codespaces → … → Stop codespace). Stopped
   codespaces cost storage only; running ones burn the free core-hours
   (120/month on personal accounts ≈ 60 h on 2 cores).
3. Don't delete the codespace unless the user asks: uncommitted work there dies with it.

## Traps already hit

| Symptom | Cause / fix |
|---|---|
| `NOT ready: 127.0.0.1:8777 is already taken` | someone ran `gh codespace ports forward` *inside* the codespace. It belongs on the laptop. Ask the user to Ctrl+C it. |
| `pip install uv` / uv read timeouts | PyPI flaky from Codespaces. `containerEnv` sets long uv/pip timeouts and retries; just re-run post-create.sh. |
| Chromium won't launch | `install-deps` needs `sudo env PATH="$PATH"` (nvm's node); fixed in post-create.sh. |
| app.github.dev URL 404 | port not forwarded; only 8777/8778 are in `forwardPorts`. |
| app.github.dev URL 302 to sign-in from the cloud session | the port is private; that is correct — test through the codespace session, don't make it public (no auth in the app). |
| pytest failures `React shell not built` | pytest ran while dev.sh was starting: it removes `shell-dist/index.html` until the watcher's first build lands. Wait for `==> ready:`. |
