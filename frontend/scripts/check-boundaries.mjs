// Import-boundary check for the shell/platform/apps layering (no eslint dep).
//
//   platform/**   may import: platform, assets            (never shell or apps)
//   apps/<x>/**   may import: platform, assets, apps/<x>, the shared apps listed
//                 in SHARED_APPS, and the shell modules listed in
//                 SHELL_OPEN_TO_APPS   (never any other shell file or app)
//   shell/**      may import: anything (it composes the apps)
//   src root      may import: anything (entry files)
//
// Run via `npm run check:boundaries`; wired into `npm run build`.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("../src", import.meta.url));

// All layer/spec comparisons use forward slashes; every derived path goes
// through this so the comparisons never depend on path.sep.
const posix = (p) => p.split(path.sep).join("/");

const files = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.(tsx|ts)$/.test(e.name)) files.push(p);
  }
})(SRC);

// Layer of a src-relative path: "platform", "shell", "apps/<name>", or null (root).
// An app's package root ("apps/explorer", from a bare "@apps/explorer" import) is
// part of that app's layer, hence the optional trailing segment.
function layerOf(rel) {
  if (rel === "platform" || rel.startsWith("platform/")) return "platform";
  if (rel === "shell" || rel.startsWith("shell/")) return "shell";
  const m = rel.match(/^apps\/([^/]+)(\/|$)/);
  if (m) return "apps/" + m[1];
  return null;
}

// Resolve an import specifier to a src-relative path, or null for externals.
function resolveSpec(spec, fileRel) {
  if (spec.startsWith("@platform/")) return "platform/" + spec.slice("@platform/".length);
  if (spec.startsWith("@shell/")) return "shell/" + spec.slice("@shell/".length);
  if (spec.startsWith("@apps/")) return "apps/" + spec.slice("@apps/".length);
  if (spec.startsWith("@assets/")) return "assets/" + spec.slice("@assets/".length);
  if (spec.startsWith(".")) return posix(path.normalize(path.join(path.dirname(fileRel), spec)));
  return null; // bare import: node_modules
}

/**
 * Apps that are EMBEDDED SURFACES rather than routes: another app hosts them as
 * a pane, the way the shell hosts a route. `apps/claude` is the only one — the
 * Claude chat is framed by the explorer's sidebar, its folder listing pane, its
 * content pane and the canvases workspace, and every one of those is an app.
 *
 * Not lifted into `platform/` instead, which was the alternative: platform may
 * not import apps either (the rule above), so a `platform/ui/ChatMount.tsx`
 * re-export would need this same exception pointing the other way — and it would
 * put a 20-file subsystem with its own protocol, panes and styles in the layer
 * that is meant to hold the pieces every app shares.
 *
 * A shared app is still an APP: it imports platform and itself and nothing else,
 * which the loop below enforces by EXCLUDING a shared app from the shared-app
 * allowance — so `apps/explorer → apps/claude` passes while `apps/claude →`
 * any other app does not, whatever else SHARED_APPS grows to hold.
 */
const SHARED_APPS = new Set(["apps/claude"]);

/**
 * SHELL MODULES AN APP MAY IMPORT — the one hole in "an app never imports
 * shell", and it is a hole with exactly one module in it.
 *
 * The rule's usual answer is the one `shell/EraseTaskModal.tsx` records: when an
 * app needs a shell component, the component moves DOWN to `platform/` and the
 * shell keeps a one-line re-export. That works when the component's own
 * dependencies are already platform-only, which the erase dialog's were.
 *
 * `shell/ScheduleTaskViews.tsx` is the case where it does not. Its row is built
 * on `shell/tasks-lib.ts` — the several thousand lines that decide what a task's
 * status ring, title line, time cell, file mark, schedule mark and unread count
 * ARE — and lifting the row means lifting that, `shell/schedule-lib.ts` under it,
 * and the Board and calendar that also read them. That is a move worth making on
 * its own merits and not as a side effect of a list swapping its row component
 * (.claude-design/design.md §B, "Risks": "if separate, lift TaskList + TaskNode
 * to platform/").
 *
 * So the chat's Recent list imports the Tasks page's row rather than copying it,
 * because the alternative is the drift this whole page's vocabulary is written
 * against: two rows that must look and read identically, maintained apart.
 *
 * `shell/tasks-lib.ts` is in the set for the same reason and no further one: the
 * chat's Recent list must be ordered by `sortForList`, the Tasks list view's own
 * sort (Akshil, 2026-09-14), and a copy of that order in the chat is the exact
 * drift this set was opened for. It is a pure module — no React, no shell
 * component — so nothing else comes with it.
 *
 * `shell/TaskPeekWho.tsx` is the third: the chat's in-session header IS the task
 * side peek's identity block (ring · TASK-nnn · title · project), so the two are
 * one component rather than two that must be kept looking alike. It was split
 * out of `shell/TaskPeek.tsx` precisely so the chat does not import the peek
 * itself — which hosts `@apps/claude` and would close a cycle.
 *
 * BY MODULE, not by layer: `apps/claude` may import THESE files and nothing else
 * out of shell, so the hole cannot quietly widen into "apps import shell".
 */
/*
 * `shell/tasksPulse` is the fourth, and it is a TRANSPORT rather than a view:
 * the one `GET /api/tasks` + `/api/tasks/changes` long-poll this document is
 * allowed to run (2026-09-15). It lives in shell because it imports
 * `shell/tasks-lib` — the pulse summary, the seen map and `mergeTaskChanges`
 * are all that module's — so it cannot move down to `platform/lib` without
 * dragging the whole task model with it. The chat subscribes because the
 * alternative is the bug this hole was opened to close: every ClaudeChat mount
 * opening its own long-poll, twelve cards on the Tasks wall exhausting the
 * browser's six-socket budget, and the page's boot reads queueing behind them.
 */
/*
 * `shell/archive-confirm` is the fifth: the "this task is running, stop it and
 * archive?" predicate and confirm hook the Tasks page's Archive doors share,
 * and the chat's Kebab is one more door. One predicate, so the chat's Archive
 * asks exactly when the cards, peek and calendar do; a copy would drift.
 */
/*
 * `terminalDockStore` (the one-boolean + one-slot-pending-request store the
 * status-bar terminal drawer and chip share) lives in `platform/lib`, not
 * shell, even though `TerminalDrawer.tsx` and the explorer's "Open in
 * Terminal" row are shell/apps files: it imports only React's
 * `useSyncExternalStore`, nothing shell-only, so `platform/ui` (which may not
 * import shell at all) can reach its `openTerminal` directly for the Claude
 * health strip and the trouble card's run affordances, and shell consumes it
 * as "anything" it's allowed to import — no hole needed for it here.
 */
const SHELL_OPEN_TO_APPS = new Set([
  "shell/ScheduleTaskViews",
  "shell/tasks-lib",
  "shell/tasksPulse",
  "shell/TaskPeekWho",
  "shell/archive-confirm",
  // The New task card itself, for the canvas editor's Claude rail
  // (shell/claude-rail/ClaudeRail): its + opens a task on the page's place over
  // the canvas, and the card it opens must BE the Tasks page's — the same
  // fields, pills, autosave and folder lock the Tasks page shows for the
  // same clone — not a second composer kept looking alike. The
  // card's own imports are shell's business (shell may import anything);
  // nothing it reaches imports apps/canvases, so no cycle.
  "shell/NewJobModal",
  // THE CLAUDE RAIL (shell/claude-rail/ClaudeRail): the right-edge column a
  // page shows while its Claude pane is shut, and the card off it. One rail
  // for the canvas page, the app page and the explorer's file and folder
  // views (2026-11-01) — it lives in shell because it hosts `@apps/claude`'s
  // chat and reads the Tasks page's row, and the two apps that draw it
  // (canvases, explorer) import this one module rather than keeping a copy
  // each. Its flag stays shell-only.
  "shell/claude-rail/ClaudeRail",
  // …and its place/chip helpers plus the place tags drawn from them
  // (shell/claude-rail PlaceTags), for the chat head (apps/claude
  // ClaudeChat, 2026-11-06) — so the chat's lazy chunk does not drag the
  // whole rail in for a few functions and one small component.
  "shell/claude-rail/claude-rail-lib",
  "shell/claude-rail/PlaceTags",
  // THE ONE TASK HEAD (shell/TaskHead, design.md "One task head, everywhere"):
  // the chat's own head in a side pane, the canvas pane and the app page's
  // pane draws the same head every task view draws. TaskHead imports only
  // TaskPeekWho (already open here) and row-fit (pure) — no cycle.
  "shell/TaskHead",
  // …and THE HEAD'S GIT MENU (shell/TaskGitMenu; Akshil, 2026-12-02): one git
  // icon in every task head for the branch / worktrees, the task's PRs and
  // Open Git. The chat draws it in its own head and portals it into a host's;
  // it lives in shell because it reads the explorer's Git gate and the rail's
  // git read. It imports apps/claude's worktree menu pieces, not ClaudeChat —
  // no cycle.
  "shell/TaskGitMenu",
  // THE WHEN MENU (shell/WhenMenu) and the payload builder under it
  // (shell/schedule-payload), for the chat composer's When pill (Akshil,
  // 2026-11-29): the composer and the New task card open ONE menu and schedule
  // through ONE builder, rather than two kept looking alike. WhenMenu imports
  // only platform, ./Dropdown and ./schedule-lib; schedule-payload is pure —
  // neither reaches back into apps, so no cycle.
  "shell/WhenMenu",
  "shell/schedule-payload",
  // THE GIT WORDS AND DOTS (shell/git-dock-lib), for the explorer's view-mode
  // control's Git dot (apps/explorer/lib/git-mode-dot; owner, 2026-12-08):
  // the same counts the rail's Git door says, said once. Pure — it imports
  // one platform type, so no cycle.
  "shell/git-dock-lib",
  // THE UNREAD RULE (shell/task-open-read, D1693): the chat's ⋮ offers Mark
  // as read / unread like every task menu, through the one action the rail's
  // menus spend, so the mark holds by the same rule everywhere. It imports
  // platform, the peek store and the pulse — none reaches back into apps.
  "shell/task-open-read",
]);

const violations = [];
for (const file of files) {
  const fileRel = posix(path.relative(SRC, file));
  const from = layerOf(fileRel);
  if (from === null || from === "shell") continue; // root + shell may import anything
  const text = fs.readFileSync(file, "utf8");
  for (const m of text.matchAll(/(?:from\s+|import\s+|import\()["']([^"']+)["']/g)) {
    const target = resolveSpec(m[1], fileRel);
    if (target === null || target.startsWith("assets/")) continue;
    const to = layerOf(target);
    // The shared-app allowance belongs to APP importers only, and never to a
    // shared app's own imports:
    //   * `platform/**` files are walked too (the loop skips only the root and
    //     shell), so an unscoped clause let a `platform/ui/ChatHost.tsx` import
    //     `@apps/claude` — contradicting this file's own header AND the argument
    //     in the SHARED_APPS comment, which declines to lift the chat into
    //     `platform/` precisely because platform may not import apps;
    //   * a shared app is still an app: without excluding `from`, the moment
    //     SHARED_APPS holds two entries they may import each other, which is the
    //     cross-app coupling this whole script exists to prevent.
    const sharedAllowed =
      from.startsWith("apps/") && !SHARED_APPS.has(from) && to !== null && SHARED_APPS.has(to);
    // …and the named shell modules, for apps only (never for platform, which may
    // not import shell at all — see SHELL_OPEN_TO_APPS).
    const shellAllowed =
      from.startsWith("apps/")
      && SHELL_OPEN_TO_APPS.has(target.replace(/\.(tsx|ts)$/, ""));
    const allowed = to === "platform" || to === from || sharedAllowed || shellAllowed;
    if (!allowed) violations.push(`${fileRel}: imports "${m[1]}" (${to ?? "src root"}) — not allowed from ${from}`);
  }
}

if (violations.length) {
  console.error("Import-boundary violations:\n" + violations.map((v) => "  " + v).join("\n"));
  console.error(
    "\nRules: platform imports only platform; an app imports only platform, itself, the shared apps (" +
      [...SHARED_APPS].join(", ") +
      ") and the named shell modules (" +
      [...SHELL_OPEN_TO_APPS].join(", ") +
      "); shell may import anything.",
  );
  process.exit(1);
}
console.log(`boundaries OK (${files.length} files)`);
