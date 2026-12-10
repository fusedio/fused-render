End-to-end tests use e2e; read ../.claude/skills/e2e/SKILL.md before writing or running one, then README.md here for this repo's setup.

This repo's rules on top of the skill:

- Run everything from `e2e/` (`npx e2e run tests/tasks.e2e.ts:<line>`). The config starts its own server on a free port with a throwaway home; never point it at a dev server.
- Pages render inside the shell's tab iframe: scope page locators with `browser.frameLocator('iframe[title="<Page>"]')`. Shell UI (sidebar, tab strip, dialogs such as New task) is the top-level `screen`.
- Seed state through the API fixtures in `tests/fixtures.ts`, not through the UI. Every test starts with no tasks.
- An `agent.act` goal must end on controls whose accessible names are stable. A row whose name contains a task number (`T003`) or a date never replays; steer the goal to a stable control instead (see the archive test).
- Some steps must stay plain locator calls, never `agent.act`: anything that ends on a URL holding a folder or session id (opening a task opens `_right=chat:<dir>:session_id=…`), and scroll-only goals (e2e records no scroll, so the model runs every time; use `locator.scrollTo('bottom')`).
- List view shows unread only as a filled dot and bold title, with nothing in the accessibility tree. Read unread on the Board (`Done, 1 unread`) or Cards (`Preview …, 1 unread`).
- After changing a test or the UI it drives, re-record with a plain `npx e2e run` and commit the changed files in `.e2e/cache/`. Then confirm with `npx e2e run --strict-cache`: it must pass with every step replayed. CI never records.
- Tests tagged `claude` run the app's real `claude` CLI on Haiku/Low. They skip unless `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` is set (env or `e2e/.env.local`).
