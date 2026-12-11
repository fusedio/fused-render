End-to-end tests use e2e; read ../.claude/skills/e2e/SKILL.md before writing or running one, then README.md here for this repo's setup.

This repo's rules on top of the skill:

- Run everything from `e2e/` (`npx e2e run tests/tasks.e2e.ts:<line>`). The config starts its own server on a free port with a throwaway home; never point it at a dev server.
- Pages render inside the shell's tab iframe: scope page locators with `browser.frameLocator('iframe[title="<Page>"]')`. Shell UI (sidebar, tab strip, dialogs such as New task) is the top-level `screen`.
- Seed state through the API fixtures in `tests/fixtures.ts`, not through the UI. Every test starts with no tasks.
- An `agent.act` goal must end on controls whose accessible names are stable. A row whose name contains a task number (`T003`) or a date never replays; steer the goal to a stable control instead (see the archive test).
- Some steps must stay plain locator calls, never `agent.act`: anything that ends on a URL holding a folder or session id (opening a task opens `_right=chat:<dir>:session_id=…`), and scroll-only goals (e2e records no scroll, so the model runs every time; use `locator.scrollTo('bottom')`).
- List view shows unread only as a filled dot and bold title, with nothing in the accessibility tree. Read unread on the Board (`Done, 1 unread`) or Cards (`Preview …, 1 unread`).
- Seed folders and files with `seedFolder()` from `tests/files.ts` (or the cleaning fixture in `tests/explorer-helpers.ts`), never `mkdtemp`. Replay compares the start route, so a folder that lands in a URL needs the fixed `/tmp/fused-render-e2e-seeded/<uuid>/<name>` shape, and explorer row names embed the Modified date, so contents get a pinned mtime.
- The test server shares this Mac's real HOME, temp dir and model cache. Never let an `agent.act` end on a screen that shows them (it lands in the recording): Home's "All files" and file search, Preferences' Integrations / Coding agents / File index / Debugging groups, AI Models' Engines tab, Community Discover (live network), the bots' Browsers dialog (this Mac's Chrome profiles). Mock the route (see `tests/home-helpers.ts`), use plain locators, or leave it out.
- Idea chips (Home, Apps, New app) are shuffled with `Math.random` on every load; seed it with `browser.addInitScript` if a recording's end screen includes them (see `tests/shell.e2e.ts`).
- Anything a test creates on the shared server (bots, prefs, terminals, apps, closed tabs, home layout) is reset in its fixture's `finally`; see the `*-helpers.ts` files.
- After changing a test or the UI it drives, re-record with a plain `npx e2e run` and commit the changed files in `.e2e/cache/`. Then confirm with `npx e2e run --strict-cache`: it must pass with every step replayed. CI never records.
- Tests tagged `claude` run the app's real `claude` CLI on Haiku/Low, signed in from your own Claude Code login locally and from the secret on CI (README.md). Use them whenever a test only needs a chat that ran; ask for a fixed reply ("reply with only the word pong") and assert nothing else about the model's words.
- Use the scripted fake (`tests/chat-helpers.ts`, `fake-claude/claude`) only for a transcript shape real Claude cannot produce on demand. Take each scripted event from a real payload (the fix PR's pytest fixture or a real transcript), not from the app's parser. After Send in a chat, steps are plain locator calls: the route holds session and run ids.
- Layout regressions use `tests/geometry.ts` (inside / no overlap / aligned), never pixel positions: CI renders with Linux fonts.
