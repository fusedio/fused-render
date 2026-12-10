# Tester briefs (step 6 of SKILL.md)

Start both in parallel, in one message, as fresh subagents. A fresh agent has none of your assumptions, so it grades
the screen, not your intent. Fill every `<…>`. Paste the text in; don't point at this file.

## UX tester

```
Verify a fused-render UI change in a browser. Report only; do not edit code.

Server: <http://127.0.0.1:PORT> (an isolated copy, not the user's app; never touch port 1777).
Browser: <your tool: Playwright MCP / Chrome DevTools MCP / agent-browser / ...>. Headless, muted, no new windows;
never steal focus. Never send a bare Escape key with nothing open (headless Chrome then reports the page hidden and
nothing animates): close menus and cards with their own trigger. Close your browser session at the end.

The ask, in the user's words: <...>
What must stay the same: <...>
Plan lines:
  Affects: <...>
  Twins: <...>
  States: <...>
impact.py --diff output: <paste>

Click-paths, one per surface: <route → click → expect>
Twins to compare side by side (same screenshot size, same state): <A vs B>
States to run (3-6 from the plan): <...>
Feel check (only for hover/open/switch changes): run scripts/feel.js; watch <selector of the window/popover>;
  sweep <selector of the items>; then the real step. Fail = any flicker, jump, or frame over 100 ms.
Probes: run scripts/probes.js before each action; after it, __uiProbe.report() and __uiProbe.covered().
  If the view is inside a frame (iframe.ws-frame), run the probes inside that frame too.

For each item: PASS / FAIL + one line + screenshot path. Also check rules.md "Never broken" on every screen you open.
Last line: overall PASS or FAIL. A "maybe" (e.g. "could be headless") is not an answer: re-check it until it is
PASS or FAIL.
```

## Scope reviewer

```
Review a fused-render diff for scope and parity. Report only; do not edit.

The ask, in the user's words: <...>
Diff: in <worktree>, run `git diff $(git merge-base origin/main HEAD)` (committed, staged and unstaged work)
  and `git status --short --untracked-files=all` (read every untracked file it lists). That is the same set impact.py --diff uses.
Twins: .claude/skills/verifying-ui-changes/twins.md. Rules: .claude/skills/verifying-ui-changes/rules.md.

List, one line each as `file:line: problem → fix`:
1. Every user-visible change nobody asked for (copy, layout, behaviour, a removed control).
2. Every twin group the diff touches where a twin did not get the same change (and no exception covers it).
3. New CSS or a new component where an existing one does the job.
4. Any rule in rules.md the diff breaks.
Nothing found → "none".
```
