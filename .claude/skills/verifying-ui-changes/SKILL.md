---
name: verifying-ui-changes
description: Use after changing anything a fused-render user sees (frontend/src, CSS, a shell view, or server code that changes what a page shows) and before calling the work done or opening the PR. Start an isolated copy of the app, open it with whatever browser tool you have, and use the changed screen like a person would. Check it with the probes (flashes, layout shifts, focus moving by itself, controls covered by something else, cut-off text), and check two tabs, narrow widths, light/dark and WebKit. Fix what you find and say what you checked in the PR.
---

# Verifying UI changes

Agents get the logic right and miss what the screen does: a dot that stays lit in a second window, a button covered by an overlay, a flash on tab switch, the caret jumping while you type. Of 64 user-visible UI fixes merged between 2026-10-14 and 2026-12-09, about three in four would have been caught by someone opening the app and looking. Unit tests and `tsc` see none of this. So before you say a UI change works, use it.

**Skip this** only when nothing renders differently (refactor, tests, docs), or when the user says they are checking the change live themselves. In that case write "not browser-checked: <reason>" in the PR.

## 1. Start your own copy of the app

Never test against the user's running app (port 1777, `~/.fused-render`) or another worktree's server. Start one for this worktree with its own home and workspace, and clear the `FUSED_RENDER_*` variables the chat passes down. An inherited `FUSED_RENDER_CANVASES_DIR` otherwise points your server at the user's canvases. See `setting-up-dev-env` for dev.sh itself.

```bash
S=<your scratchpad>/ui-check
mkdir -p $S/home $S/ws/canvas
nohup env -u FUSED_RENDER_WORKBENCH_PLUGIN_DIR -u FUSED_RENDER_FUSED_CLI_DIR -u FUSED_RENDER_CANVASES_DIR \
  -u FUSED_RENDER_DESKTOP_INSTANCE_ID -u FUSED_RENDER_DESKTOP_INSTANCE_TOKEN -u FUSED_RENDER_ORIGIN \
  -u FUSED_RENDER_WORKSPACE_DIR -u FUSED_RENDER_HOME_DIR -u FUSED_RENDER_SKILL_PLUGIN_DIR \
  FUSED_RENDER_HOME=$S/home FUSED_RENDER_DIR=$S/ws FUSED_RENDER_CANVASES_DIR=$S/ws/canvas \
  scripts/dev.sh --no-browser > $S/dev.log 2>&1 &
until grep -qE '==> (ready|NOT ready):' $S/dev.log; do sleep 2; done; grep -E '==> (dev port|ready|NOT ready)' $S/dev.log
```

Then put the app in the state your change needs. Skip onboarding, and turn on any pref your change sits behind:

```bash
O=http://127.0.0.1:<port>; H='-H X-Fused:1 -H Content-Type:application/json'
curl -s $H -X POST $O/api/onboarding/complete
curl -s $H -X PUT  $O/api/prefs -d '{"workspace_tabs_enabled":true}'   # only the flags you need
```

- The app runs in a plain browser tab at `$O/<route>`. Native-only bridges turn into no-ops there.
- A frontend save rebuilds in about 5 s. Pages return 500 ("React shell not built") until it finishes, so wait and reload.
- Never run `vite build` or `npm run build` while dev.sh is up, and never `pkill` dev servers.
- When you are done, run `scripts/dev.sh --cleanup`.

## 2. Use any browser tool you have

You need to open a URL, click and type, take a screenshot, run JavaScript in the page, open a second tab, and change the window size. Any of these will do. Use whichever is already set up, and don't install a new MCP server without asking the user.

| Tool | Notes |
|---|---|
| Playwright MCP | Run JS with `browser_evaluate`, tabs with `browser_tabs`, size with `browser_resize`. `--browser webkit` gives the Mac window's engine. |
| Chrome DevTools MCP | Run JS with `evaluate_script`. Also has `emulate` (theme, throttling) and performance traces for jank. |
| agent-browser, Claude in Chrome, argent (Chromium), others | Any tool that can run JS in the page works. |
| None | Use `scripts/sweep.mjs` (below) for screenshots and probes. For clicks, write a short `playwright-core` script next to it. |

## 3. Use the changed screen like a person

First write two lines: what the change should do, and what must stay the same. Then go through the list below, looking at a screenshot after each step.

- **The main action**, then the same action twice quickly, then reload (does it persist?), then cancel, Esc or undo.
- **The states around it**: empty, loading (throttle the network if your tool can), error (bad input, server stopped), very long text, many items.
- **Keyboard**: Tab through the changed area, then Enter and Esc. After a menu or dialog closes, focus should return to where it was.
- **Anything that updates while you are doing something else**: a streaming reply, a running task, a background chat. Keep typing while it runs.

## 4. Run the probes

`scripts/probes.js` finds what a screenshot misses.
1. Pass the whole file to your tool's run-JS call. If the tool takes an expression, paste the file as it is. If it takes a function (Playwright MCP `browser_evaluate`, DevTools MCP `evaluate_script`), wrap it: `() => { <file> ; return typeof __uiProbe }`.
2. Do the action and wait about a second.
3. Run `__uiProbe.report()` and `__uiProbe.covered()`. Use `__uiProbe.reset()` between actions.

| Field | What it means |
|---|---|
| `flashes` | Something was on screen for less than 400 ms, or was torn down and drawn again |
| `layoutShift` | Content moved without input. A total above about 0.05 near your change is a jump. Chromium only. |
| `unpromptedFocus` | Focus moved, or was lost to `body`, with no click or keypress just before. This is the caret-stealing bug. |
| `coveredControls` | A button or link whose centre is under another element, so it can't be clicked |
| `cutOffText`, `spillsOutOfBox`, `pageScrollsSideways` | Text cut off, text drawn outside its box, or a horizontal scrollbar on the page |
| `errors` | Thrown errors, unhandled rejections and `console.error` |

Treat every entry as a candidate. Spinners and tooltips are meant to come and go, so look at the ones near your change. A probe injected after load misses load-time flashes; `sweep.mjs` installs it before the page runs.

## 5. Sweep widths, themes and engines

The Mac app window is WebKit. Some bugs only happen there (#1748, the chat jumping to the top, never showed in Chrome). Check the changed routes at 390, 900 and 1440 px, in light and dark, in Chromium and WebKit:

```bash
npm install --prefix .claude/skills/verifying-ui-changes/scripts            # once
npx --prefix .claude/skills/verifying-ui-changes/scripts playwright-core install webkit   # once
node .claude/skills/verifying-ui-changes/scripts/sweep.mjs --url $O/tasks --url $O/bots
```

It prints one line per page with anything worth a look. It saves the screenshots and a `report.json` under `scripts/out/` (gitignored). Open the screenshots. Your browser tool's resize, theme emulation and WebKit mode do the same job if you prefer.

## 6. Two tabs, one server

Do this if the change touches anything shown in more than one place: unread dots, task or chat state, lists, drafts, prefs.
1. Open the same route in two tabs.
2. Act in tab A. Tab B should update within a few seconds without a reload.
3. Then do it the other way round.

#2780 (a stuck "finished" dot) and #2605 (a lost form line) were both this.

## 7. Fix, then report

- Fix what you found in this change, and re-run only the check that failed.
- Add a short **UI check** section to the PR body:
  - the routes and states you used;
  - the sweep matrix;
  - what the probes flagged and what you fixed;
  - what you could not check.
- Show the user the screenshots that matter in the chat.

## What this cannot see

The native window itself is out of reach of all of this:
- CEF/WKWebView-only behaviour beyond what Playwright WebKit reproduces;
- window drag, resize and title bar;
- dock, menu bar, Mission Control;
- Linux GTK windows.

If your change touches those, say so in the PR so the user checks it in the app.
