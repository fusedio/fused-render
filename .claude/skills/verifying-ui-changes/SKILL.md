---
name: verifying-ui-changes
description: Use for any change a fused-render user sees (frontend/src, CSS, a shell view, or server code that changes what a page shows), at three points. Before writing code, map every surface, twin and state the change reaches (scripts/impact.py) and put Affects / Twins / States in the plan. While building, follow rules.md and change twins together. Before calling it done or opening the PR, start an isolated copy of the app; smoke-check it; typecheck (CI runs the tests); get the test matrix from impact.py --diff; have a UX tester and a scope reviewer run in parallel, using the probes, the width/theme/engine sweep and two tabs; fix; and add a "UI check" section to the PR.
---

# Building and verifying UI changes

Agents get the logic right and miss what the screen does: a dot that stays lit in a second window, a button covered by an overlay, a flash on tab switch, a head that looks different in one of its five hosts. Of 64 user-visible UI fixes merged between 2026-10-14 and 2026-12-09, about three in four would have been caught by someone opening the app and looking. Most of the rest were parity misses: the change reached one surface and not its twin. Unit tests and `tsc` catch none of this.

So this skill runs before you write code (find everything the change reaches), while you build (one set of rules), and before you say it works (use it, and have someone else use it).

```mermaid
flowchart TD
  A[Ask] --> B["impact.py &lt;files&gt;<br/>surfaces, coupling, twins, states"]
  B --> C["Plan: Affects / Twins / States<br/>user OK"]
  C --> D["Build: rules.md<br/>twins change together"]
  D --> E["Own server<br/>isolated home + TMPDIR"]
  E --> F["Smoke: loads, no errors,<br/>change visible"]
  F --> G["Typecheck<br/>(tests run in CI)"]
  G --> H["impact.py --diff<br/>= test matrix"]
  H --> I["UX tester<br/>click-paths, twins, states,<br/>probes, feel, sweep, two tabs"]
  H --> J["Scope reviewer<br/>unasked changes, missed twins"]
  I --> K{All pass?}
  J --> K
  K -- "no (max 2 loops)" --> D
  K -- yes --> L["PR with UI check section"]
  L -. "bug found later" .-> M["+1 line in twins / states / rules"]
```

**Skip it** only when nothing renders differently (refactor, tests, docs), or when the user says they will check the change live themselves. Then write "not browser-checked: <reason>" in the PR.

Files here:
- `rules.md`: what good UI means in this app. Read it before building.
- `twins.md`: surfaces the user sees as one thing. `states.md`: states where bugs have happened.
- `testers.md`: briefs for the two tester agents.
- `scripts/impact.py`: the impact map. `scripts/probes.js` and `scripts/feel.js`: in-page checks. `scripts/sweep.mjs`: screenshots across widths, themes and engines.

## Before code

### 1. Map what the change reaches

Name the files or components you are about to touch, then run this from the repo or worktree:

```bash
python3 .claude/skills/verifying-ui-changes/scripts/impact.py TaskHead shell/claude-rail/RailPeek.tsx
```

It prints:
- TOUCHED: the files it resolved;
- SURFACES: what renders them;
- COUPLING: files sharing a storage key, event, CSS class or flag with no import link;
- TWINS: groups from `twins.md` that must stay identical;
- STATES: the checklist from `states.md`.

For each line, decide: change it too, or leave it on purpose. Twins change together unless the user said otherwise or the twin's `exceptions` say so.

### 2. Put three lines in the plan

```
Affects: <surfaces and coupled files you will change or must re-check>
Twins:   <groups, and what must stay identical>
States:  <the 3-6 states this change can break>
```

Get the user's OK on the plan before building. These three lines become the test matrix in step 6.

## While building

- Follow `rules.md`. Reuse the existing component and class; new CSS for an existing kind of element is a defect.
- Apply the change to every twin from step 1 in the same PR.
- Change only what was asked. Note other UI ideas in the PR instead of shipping them.

## Before done

### 3. Start your own copy of the app

Never test against the user's running app (port 1777, `~/.fused-render`) or another worktree's server. Three things must be your own:
- **Server:** `dev.sh` on startup stops the dev.sh already recorded for this worktree. If one is running here (a developer may be using it), don't start yours: ask, or use another worktree.
- **Home:** a fresh `FUSED_RENDER_HOME` keeps prefs, task numbers, stars and drafts away from the user's.
- **`TMPDIR`:** Claude run folders live under the system temp folder. Without your own `TMPDIR`, your server sees the user's live runs, and its watchers act on them.

Also clear every `FUSED_RENDER_*` variable the chat passes down. An inherited `FUSED_RENDER_CANVASES_DIR` points your server at the user's canvases, and an empty `FUSED_RENDER_BRANCH` makes dev.sh use port 1777. See `setting-up-dev-env` for dev.sh itself.

```bash
P=.dev-pids/dev.sh.pid
if [ -f $P ] && kill -0 "$(head -1 $P)" 2>/dev/null; then echo "dev.sh already runs in this worktree: ask before replacing it"; exit 1; fi
S=<your scratchpad>/ui-check
mkdir -p $S/home $S/ws/canvas $S/tmp
# A free port of our own, so the server can never take 1777 even when the desktop app is not running.
PORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
# Drop every FUSED_RENDER_* the chat passed down (branch, log/cache dirs, canvases, instance ids...), then set ours.
nohup env $(env | grep -oE '^FUSED_RENDER_[A-Z0-9_]+' | sed 's/^/-u /') \
  FUSED_RENDER_BRANCH=ui-check TMPDIR=$S/tmp FUSED_RENDER_HOME=$S/home FUSED_RENDER_DIR=$S/ws \
  FUSED_RENDER_CANVASES_DIR=$S/ws/canvas \
  scripts/dev.sh --no-browser --port $PORT > $S/dev.log 2>&1 &
DEV=$!
# One loop, at most ~4 min. Only dev.sh's `==> ready:` counts: it prints it after checking that the listener
# on the port belongs to this run. (cli.py's "serving at" comes before the bind, so it can't prove that.)
ok=
for i in $(seq 1 120); do
  kill -0 $DEV 2>/dev/null || break                                   # dev.sh died (e.g. port taken)
  grep -qE '==> NOT ready:|falling back to a single launch' $S/dev.log && break
  grep -q "==> ready: http://127.0.0.1:$PORT/" $S/dev.log && curl -sf -m 2 -o /dev/null http://127.0.0.1:$PORT/ && { ok=1; break; }
  sleep 2
done
if [ -z "$ok" ]; then tail -40 $S/dev.log; scripts/dev.sh --cleanup; echo "server not ready: stopped it; nothing below may run"; exit 1; fi
echo "ready on $PORT"
```

Continue only after `ready on <port>`. If dev.sh dies, prints `NOT ready`, or the port doesn't answer within 4 minutes, the block shows the log, stops the server it started, and exits. The ready check needs dev.sh's auto-reload path: if the log says it fell back to a single launch, install `watchfiles` in the venv and start again. The next steps send requests, and they must never reach the user's app.

Then set up the state your change needs. Skip onboarding, and turn on only the prefs your change sits behind. Check that each call returns 200:

```bash
O=http://127.0.0.1:$PORT; H='-H X-Fused:1 -H Content-Type:application/json'
curl -s -o /dev/null -w '%{http_code}\n' $H -X POST $O/api/onboarding/complete
curl -s -o /dev/null -w '%{http_code}\n' $H -X PUT $O/api/prefs -d '{"canvases_enabled":true}'   # example; 400 = unknown or retired key
```

A fresh home is empty, so it can't show "many items", long names or a running task. When your states need those, copy a realistic `claude-sessions` folder into `$S/home` before starting, or create the items through the UI.

- The app runs in a plain browser tab at `$O/<route>`. Native-only bridges do nothing there.
- A frontend save rebuilds in about 5 s. Until then pages return 500 ("React shell not built"): wait and reload.
- Never run `vite build` or `npm run build` while dev.sh is up, and never `pkill` dev servers.
- When you are done, run `scripts/dev.sh --cleanup`.

### 4. Smoke check (you, about 2 minutes)

- Confirm the server runs this worktree's code: a string you changed is in the served bundle.
- Open the changed route. No console or page errors; the server log is clean; the change is visible in a screenshot you have looked at.
- Fix any failure here before going on.

Use any browser tool you have. You need to open a URL, click and type, take a screenshot, run JavaScript in the page, open a second tab, and resize the window. Use whichever is already set up; don't install a new MCP server without asking the user. Stay headless and muted, never take focus from the user's windows, and close the session when you are done.

| Tool | Notes |
|---|---|
| Playwright MCP | Run JS with `browser_evaluate`, tabs with `browser_tabs`, size with `browser_resize`. `--browser webkit` gives the Mac window's engine. |
| Chrome DevTools MCP | Run JS with `evaluate_script`. Also has `emulate` (theme, throttling) and performance traces for jank. |
| agent-browser, Claude in Chrome, others | Any tool that can run JS in the page works. In headless Chrome, a bare Escape with nothing open flips `document.hidden` and stops animations: close things with their own trigger. |
| None | `scripts/sweep.mjs` (step 10) gives screenshots and probes. For clicks, write a short `playwright-core` script next to it. |

### 5. Typecheck; leave the test suite to CI

- Run `npm run typecheck` in `frontend/`. Unit tests don't see the screen, and CI runs the ones your change can affect (`scripts/ci_affected_tests.py`) on every push, so don't run `bun test` locally as part of this flow.
- Write or update a test when you change logic that has one (see `writing-tests-that-dont-flake`), and let CI run it.

### 6. Get the test matrix

```bash
python3 .claude/skills/verifying-ui-changes/scripts/impact.py --diff        # base: origin/main
```

It reads frontend files only. For a server-only change that alters a page (it prints "no frontend files changed"), name the components that render that data and run `impact.py <Component> …` instead.

Start from the plan's Affects / Twins / States lines, and add any surface, coupling or twin the diff shows that the plan missed. The result has:
- the click-paths, one per surface;
- the twin pairs to compare side by side;
- the 3–6 states to run.

### 7. Two testers, in parallel

Start both in one message, from the briefs in `testers.md`, with every blank filled in:
- **UX tester**: walks the matrix in the browser using steps 8–11 and grades every item PASS/FAIL with a screenshot.
- **Scope reviewer**: reads the diff for changes nobody asked for, twins left out, new CSS where a component exists, and broken rules.

A fresh agent judges the screen, not what you meant it to do. For a one-line style fix you can run steps 8–11 yourself, but still compare the twins.

### 8. Use the changed screen like a person

First write two lines: what the change should do, and what must stay the same. Then, looking at a screenshot after each step:
- **The main action**, then the same action twice quickly, then reload (does it persist?), then cancel or undo.
- **The states around it**: the plan's states, plus empty, loading (throttle the network if the tool can), error (bad input, server stopped), very long text and many items.
- **Twins**: do the same in each twin and compare screenshots side by side. "Same as X" means open X, not remember X.
- **Keyboard**: Tab through the changed area, then Enter. After a menu or dialog closes, focus should go back to where it was.
- **Anything that updates while you do something else**: a streaming reply, a running task, a background chat. Keep typing while it runs.

### 9. Run the probes

`scripts/probes.js` finds what a screenshot misses. `scripts/feel.js` adds hover and switch checks for windows, popovers and menus.
1. Pass the whole file to your tool's run-JS call. If the tool takes an expression, paste the file as it is. If it takes a function (Playwright MCP `browser_evaluate`, DevTools MCP `evaluate_script`), wrap it: `() => { <file> ; return typeof __uiProbe }`.
2. Do the action and wait about a second.
3. Run `__uiProbe.report()` and `__uiProbe.covered()`. Use `__uiProbe.reset()` between actions.
4. For a hover/open/switch change, follow the steps at the top of `feel.js`. It fails on any close-then-reopen flicker, any jump over 4 px, and any frame over 100 ms.

Pages under workspace tabs draw the route inside `iframe.ws-frame`. A probe in the top page does not see inside it. Run the probes inside that frame too (your tool's frame selector, or `sweep.mjs`, which covers frames).

| Field | What it means |
|---|---|
| `flashes` | Something was on screen for less than 400 ms, or was torn down and drawn again |
| `layoutShift` | Content moved without input. A total above about 0.05 near your change is a jump. Chromium only. |
| `unpromptedFocus` | Focus moved, or was lost to `body`, with no click or keypress just before. This is the caret-stealing bug. |
| `coveredControls` | A button or link whose centre is under another element, so it can't be clicked |
| `cutOffText`, `spillsOutOfBox`, `pageScrollsSideways` | Text cut off, text drawn outside its box, or a horizontal scrollbar on the page |
| `errors` | Thrown errors, unhandled rejections and `console.error` |

Every entry is a candidate, not a verdict. Spinners and tooltips are meant to come and go, so look at the ones near your change. A probe injected after load misses load-time flashes; `sweep.mjs` installs it before the page runs.

### 10. Sweep widths, themes and engines

The Mac app window is WebKit, and some bugs only happen there (#1748, the chat jumping to the top, never showed in Chrome). Check the changed routes at 390, 900, 1100 and 1440 px (the widths in `rules.md`), in light and dark, in Chromium and WebKit:

```bash
npm install --prefix .claude/skills/verifying-ui-changes/scripts            # once
npx --prefix .claude/skills/verifying-ui-changes/scripts playwright-core install webkit   # once
node .claude/skills/verifying-ui-changes/scripts/sweep.mjs --url $O/tasks --url $O/bots
```

It sets the app's own theme for each pass, because the app ignores the browser's colour scheme. It prints one line per page with anything worth a look, and saves the screenshots and a `report.json` under `scripts/out/` (gitignored). Open the screenshots. Your browser tool's resize and WebKit mode can do the same job, but then set the app's theme yourself.

### 11. Two tabs, one server

Do this if the change touches anything shown in more than one place: unread dots, task or chat state, lists, drafts, prefs.
1. Open the same route in two tabs.
2. Act in tab A. Tab B should update within a few seconds without a reload.
3. Then do it the other way round.

#2780 (a stuck "finished" dot) and #2605 (a lost form line) were both this.

### 12. Fix, then report

- Fix every FAIL, every unasked change (revert it) and every missed twin. Re-run only the checks that failed. After two rounds, report what is still open instead of looping.
- A tester's "maybe" (for example "could be a headless quirk") is not a result: re-check it until it is fixed or confirmed real.
- Add a short **UI check** section to the PR body. It is required for every PR that changes what a user sees:
  - the Affects / Twins / States lines;
  - the routes, states and twins checked;
  - the sweep matrix;
  - what the probes and testers flagged, and what you fixed;
  - what you could not check, with 1–3 manual steps for the reviewer.
- Show the user the screenshots that matter in the chat.

### 13. Teach the next change

When a UI bug gets past this (in review, from QA, from a user), add one line where it would have been caught:
- a twin → `twins.md`;
- a state → `states.md`;
- a rule someone stated → `rules.md`.

Replace stale lines instead of appending, and keep each file under about 50 lines. This is how the next agent avoids the same miss.

## What this cannot see

The native window itself is out of reach of all of this:
- CEF/WKWebView-only behaviour beyond what Playwright WebKit reproduces;
- window drag, resize and title bar;
- dock, menu bar, Mission Control;
- Linux GTK windows.

If your change touches those, say so in the PR so the reviewer checks it in the app.
