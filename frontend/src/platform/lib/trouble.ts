// When the app cannot do the thing at all — Claude Code missing, a session
// that would not start, the config that would not load, a template registry
// that will not parse (SPEC §42).
//
// **Why this is a module and not four `catch` blocks.** These failures share a
// shape: the app is fine, something *around* it is not, and the person looking
// at the screen can usually fix it in a minute IF they are told which minute to
// spend. A bare red string is the opposite of that — it names a symptom in our
// vocabulary and leaves the user to guess whether they broke it, we broke it,
// or it is broken for everyone.
//
// So every one of them resolves to the same three answers: what happened in
// plain words, what to do about it, and one block of text they can paste
// somewhere — into their own AI, or into an issue — that carries enough for
// somebody else to act on. The download page (render.fused.io) already sorts
// these into four cases with working deep links, so this file speaks its
// vocabulary rather than inventing a second one.

/** The download page's four troubleshooting tabs, verbatim (`data-err`). */
export type TroubleKind = "notfound" | "login" | "limit" | "raw";

import { bundleName, displayName, userDataDir as flavorUserDataDir } from "@platform/lib/flavor";

export const HELP_BASE = "https://render.fused.io";

/** The install line the download page tells people to run (guide step 1). */
export const CLAUDE_INSTALL_COMMAND = "curl -fsSL https://claude.ai/install.sh | bash";

/** The same step on Windows, where the in-app terminal is PowerShell. */
export const CLAUDE_INSTALL_COMMAND_WINDOWS = "irm https://claude.ai/install.ps1 | iex";

/** Codex's documented install route (docs/CODEX_BACKEND.md D10). */
export const CODEX_INSTALL_COMMAND = "npm install -g @openai/codex";

/** Gemini CLI's documented install route (docs/GEMINI_BACKEND.md D10). */
export const GEMINI_INSTALL_COMMAND = "npm install -g @google/gemini-cli";

/** OpenCode's documented install route (docs/OPENCODE_BACKEND.md D10). */
export const OPENCODE_INSTALL_COMMAND = "npm install -g opencode-ai";

/** Cursor CLI's documented install route (docs/CURSOR_BACKEND.md D10). */
export const CURSOR_INSTALL_COMMAND = "curl https://cursor.com/install -fsS | bash";

// TWO TIERS, and the split is the whole correctness argument.
//
// Some phrases NAME the thing — "claude cli not found", "please run /login" —
// and mean what they say wherever they appear. Others describe only the SHAPE
// of a failure: `ENOENT`, "no such file", "command not found", "authentication
// failed". Those say nothing about the subject, and this app produces them
// constantly about files, mounts and credentials that have nothing to do with
// Claude Code.
//
// Treating the second tier as unconditional is how "could not write the
// incident file: [Errno 2] No such file or directory" ends up telling a user to
// install Claude Code — a disk-path problem answered with a download link. That
// is the same wrong-advice failure TR-2 exists to prevent, arriving from the
// other side, so a shape only counts when the message is ABOUT Claude.
//
// PER AGENT since the Copilot backend (docs/COPILOT_BACKEND.md D13): a Copilot
// session's failure is about Copilot, so its shapes count when the message
// names THAT. The named phrases stay Claude's — Copilot's own error texts are
// an assumption the contract lists (§10), and inventing patterns for them
// would be guessing. The Claude output is unchanged. Codex likewise
// (docs/CODEX_BACKEND.md D13): its shapes count when the message names Codex
// or the account it signs in with; Gemini's (docs/GEMINI_BACKEND.md D13) when
// it names Gemini or Google; OpenCode's (docs/OPENCODE_BACKEND.md D13) when
// it names OpenCode or a provider/model ("provider", "model", "api key");
// Cursor's (docs/CURSOR_BACKEND.md D13) when it names Cursor.
const ABOUT_CLAUDE = /claude/i;
const ABOUT_COPILOT = /copilot|github/i;
const ABOUT_CODEX = /codex|openai|chatgpt/i;
const ABOUT_GEMINI = /gemini|google/i;
const ABOUT_OPENCODE = /opencode|open code|provider|api key/i;
const ABOUT_CURSOR = /cursor/i;

// Unconditional: these name Claude Code or quote the CLI's own vocabulary.
const NAMED: [TroubleKind, RegExp][] = [
  // "oauth session expired" / "login reached its time limit": the headless
  // CLI's own phrases for a dead refresh token and an aged-out login, which
  // name neither Claude nor /login. NOT the bare "failed to authenticate"
  // they open with: a mount or a tool says that about its own credentials.
  ["login", /please run \/login|invalid api key|oauth session expired|login reached its time limit/i],
  ["limit", /usage limit|session limit/i],
  ["notfound", /claude code isn'?t installed|claude cli not found|claude not found/i],
];

// COPILOT'S OWN MARKERS (docs/COPILOT_BACKEND.md D13), unconditional for a
// Copilot session the way NAMED is for Claude: the CLI's errors need not name
// itself, and a refused sign-in or a spent allowance is the same fix whatever
// the sentence around it says. KEEP IN SYNC BY HAND with
// `account_error_markers` / `limit_error_markers` in
// fused_render/agent_backends/copilot.py.
const COPILOT_NAMED: [TroubleKind, RegExp][] = [
  ["login", /authentication required|auth_required|not logged in|copilot login|no copilot access|not authorized/i],
  ["limit", /ai credits|premium request|rate.?limit|quota/i],
  // The server's own sentence for a binary it could not find (agent.py's
  // `_copilot_bin`), which names no shell and no ENOENT.
  ["notfound", /copilot cli not found/i],
];

// CODEX'S OWN MARKERS (docs/CODEX_BACKEND.md D13, §8), unconditional for a
// Codex session as Copilot's are for Copilot. KEEP IN SYNC BY HAND with
// `account_error_markers` / `limit_error_markers` in
// fused_render/agent_backends/codex.py. `429` is matched as a whole number
// here, so a port or a byte count that merely contains it is not a limit.
const CODEX_NAMED: [TroubleKind, RegExp][] = [
  ["login", /not logged in|requiresopenaiauth|codex login|unauthorized|authentication|login required|sign in/i],
  ["limit", /rate limit|usage limit|quota|insufficient_quota|spend control|too many requests|\b429\b/i],
  ["notfound", /codex cli not found/i],
];

// GEMINI'S OWN MARKERS (docs/GEMINI_BACKEND.md D13, §8), unconditional for a
// Gemini session. KEEP IN SYNC BY HAND with `account_error_markers` /
// `limit_error_markers` in fused_render/agent_backends/gemini.py. `429` is
// matched as a whole number here, as Codex's is; "sign in" needs word
// boundaries ("design in" is not a login failure). Not markers, on purpose:
// PERMISSION_DENIED (Google's "API not enabled on this project" / IAM
// refusal, which Sign in does not fix) and the bare number 401 (a byte count
// or a port) — "unauthorized" is the word an HTTP 401 carries.
const GEMINI_NAMED: [TroubleKind, RegExp][] = [
  ["login", /api key is missing|authentication required|not logged in|not signed in|unauthenticated|unauthorized|invalid_grant|login required|\bsign in\b/i],
  ["limit", /resource_exhausted|rate limit|quota|too many requests|\b429\b/i],
  ["notfound", /gemini cli not found/i],
];

// OPENCODE'S OWN MARKERS (docs/OPENCODE_BACKEND.md D13, §8), unconditional for
// an OpenCode session. KEEP IN SYNC BY HAND with `account_error_markers` /
// `limit_error_markers` in fused_render/agent_backends/opencode.py. `429` is
// matched as a whole number here, as Codex's is. "Signed in" for OpenCode
// means "has a usable provider", so a missing provider or model is a login
// failure too — Sign in (`opencode auth login`) is what fixes it.
const OPENCODE_NAMED: [TroubleKind, RegExp][] = [
  ["login", /no api key|not authenticated|unauthorized|invalid api key|provider not found|model not found|not signed in/i],
  ["limit", /rate limit|quota|too many requests|\b429\b|overloaded/i],
  ["notfound", /opencode (?:cli )?not found/i],
];

// CURSOR'S OWN MARKERS (docs/CURSOR_BACKEND.md D13, §8), unconditional for a
// Cursor session. KEEP IN SYNC BY HAND with `account_error_markers` /
// `limit_error_markers` in fused_render/agent_backends/cursor.py. `429` is
// matched as a whole number here, as Codex's is.
const CURSOR_NAMED: [TroubleKind, RegExp][] = [
  ["login", /authentication required|not logged in|not signed in|api key is invalid|unauthenticated|unauthorized|login required|agent login/i],
  ["limit", /rate limit|usage limit|quota|too many requests|\b429\b|resource_exhausted/i],
  ["notfound", /cursor-agent (?:cli )?not found/i],
];

/** Each non-Claude agent's unconditional markers and subject test. Claude's
 *  are `NAMED` / `ABOUT_CLAUDE`, and any id not here reads as Claude. */
const AGENT_TROUBLE: Record<string, { named: [TroubleKind, RegExp][]; about: RegExp }> = {
  copilot: { named: COPILOT_NAMED, about: ABOUT_COPILOT },
  codex: { named: CODEX_NAMED, about: ABOUT_CODEX },
  gemini: { named: GEMINI_NAMED, about: ABOUT_GEMINI },
  opencode: { named: OPENCODE_NAMED, about: ABOUT_OPENCODE },
  cursor: { named: CURSOR_NAMED, about: ABOUT_CURSOR },
};

// An ENOENT whose path sits INSIDE an agent's own config dir (or is the dir
// itself) is a missing settings or credentials file of an installed CLI, not
// a missing CLI: the notfound shape must not read it as "install the CLI".
// Unless the path's last segment IS the binary: `~/.claude/local/claude` is
// a real (legacy) install location, and a half-removed one is a missing CLI.
const AGENT_CONFIG_PATH = /[\\/]\.(?:claude|copilot|codex|gemini|opencode|cursor)(?:[\\/]|['"\s]|$)/i;
const CLI_BINARY_PATH = /[\\/](?:claude|copilot|codex|gemini|opencode|cursor-agent)(?:\.cmd|\.exe)?(?=$|['"\s:,)])/i;

// Only when the message is about Claude — see above.
const SHAPES: [TroubleKind, RegExp][] = [
  ["login", /not (?:signed|logged) in|oauth|authenticat/i],
  ["limit", /rate.?limit|quota/i],
  ["notfound", /couldn'?t be found|command not found|enoent|no such file/i],
];

/** Which of the download page's cases this message is, for the deep link and
    the wording. Anything unrecognised is `raw`, which is a real answer there
    ("Some other error message") and not a fallback we invented.
    
    Both tiers are ordered most-specific first within themselves: "not signed
    in" and "usage limit" are things a FOUND claude says, so they are tested
    before the could-not-find patterns, which are the broadest. */
export function troubleKind(message: string, backend = "claude"): TroubleKind {
  const text = String(message || "");
  const agent = AGENT_TROUBLE[backend];
  if (agent) {
    for (const [kind, re] of agent.named) if (re.test(text)) return kind;
  }
  for (const [kind, re] of NAMED) if (re.test(text)) return kind;
  if ((agent ? agent.about : ABOUT_CLAUDE).test(text)) {
    for (const [kind, re] of SHAPES) {
      if (!re.test(text)) continue;
      if (kind === "notfound" && AGENT_CONFIG_PATH.test(text) && !CLI_BINARY_PATH.test(text)) return "raw";
      return kind;
    }
  }
  return "raw";
}

/** The troubleshooting section, opened on the matching case. The page reads
    `#troubleshooting-<kind>` and selects that tab (its `honorHash`), so this is
    a deep link and not just a pointer at a long page. */
export function troubleHelpUrl(kind: TroubleKind): string {
  return `${HELP_BASE}/#troubleshooting-${kind}`;
}

/** Whether this failure is about Claude Code itself rather than about us —
    the cases where installing or signing in is the fix. */
export function isClaudeTrouble(kind: TroubleKind): boolean {
  return kind !== "raw";
}

/** The fix (platform/lib/fixes) an agent CLI's failure names, read off
    the CLI's OWN text — the one place a text read is sanctioned, because that
    text is all a CLI gives us. Only where the server did not already set `fix`
    at the raise site: a caller passes `fixOf(err) ?? troubleFix(msg, backend)`.
    notfound → install, login → sign in; limit and raw have no screen that
    fixes them, so no button. KEEP the ids in sync with fixes.py. */
export function troubleFix(message: string, backend: string | null | undefined = "claude"): string | null {
  const id = backend || "claude";
  switch (troubleKind(message, id)) {
    case "notfound":
      return `agent-install:${id}`;
    case "login":
      return `agent-login:${id}`;
    default:
      return null;
  }
}

export interface TroubleFacts {
  /** Where fused-render is installed — the first thing anyone asks. */
  install_root?: string;
  version?: string;
  platform?: string;
  python?: string;
  /** The route this happened on, when it narrows anything down. */
  page?: string;
}

export interface TroubleContext extends TroubleFacts {
  /** What the app was trying to do, in the user's terms. */
  what: string;
  /** The failure, verbatim. Never reworded — a paraphrase is not searchable. */
  error: string;
  /** Which agent the failure is about — "claude" when absent. Picks the
   *  classifier's subject and the brief's steps (D13). */
  backend?: string;
}

/** The block behind "Copy the details".
 *
 * Written to be PASTED — into the user's own AI, or into an issue — so it is
 * self-describing rather than a dump: it says what was happening before it says
 * what went wrong, and it carries the installation it happened in, because
 * "which copy of the app is this?" is the question every answer depends on and
 * the one a user cannot look up.
 *
 * Deliberately plain text with no secrets: paths, a version, an OS string and
 * the error. Nothing here is read from the user's files.
 *
 * NO "Error:" HEADING WITH NOTHING UNDER IT (R1-3). The card stopped drawing an
 * empty verbatim box (P3R1-8) but this went on printing
 * `Error:\n(no message)` — so the boot failure's "Copy the details" handed on
 * the very string the owner took off the screen, as the only machine fact in
 * it. A failure with no words to quote gets no section: what the app was doing,
 * the installation, and the help URL are what that clipboard is worth, and they
 * are all still there.
 */
export function troubleReport(ctx: TroubleContext): string {
  const kind = troubleKind(ctx.error, ctx.backend);
  const said = String(ctx.error || "").trim();
  const lines = [
    `${displayName()} — problem report`,
    "",
    `What the app was doing: ${ctx.what}`,
    "",
    ...(said ? ["Error:", said, ""] : []),
  ];
  const facts: string[] = [];
  if (ctx.version) facts.push(`${displayName()} v${ctx.version}`);
  if (ctx.install_root) facts.push(`Installation: ${ctx.install_root}`);
  if (ctx.platform) facts.push(`Platform: ${ctx.platform}`);
  if (ctx.python) facts.push(`Python: ${ctx.python}`);
  if (ctx.page) facts.push(`Page: ${ctx.page}`);
  if (facts.length) lines.push(...facts, "");
  lines.push(`Help: ${troubleHelpUrl(kind)}`);
  return lines.join("\n");
}

/** POSIX single-quoting for a word going into a pasted command, left bare
 *  when it needs none (`FusedRender.app`). */
function shellQuote(s: string): string {
  if (/^[A-Za-z0-9._\/-]+$/.test(s)) return s;
  return "'" + s.replace(/'/g, `'\\''`) + "'";
}

/** How to find the installation when we cannot state it.
 *
 * SEVERAL SURFACES HAVE NO PATH TO STATE, for two different reasons. The boot
 * failure cannot describe itself at all — `/api/config` is what failed, so
 * there is no version, no platform and no install root. The others simply do
 * not pay for one: the preview fallback and the builder's hero render from
 * config alone, and the snapshot that carries the install root costs a `brew`
 * shell-out, which is not a thing to spend on a card that may render on any
 * failed preview. The chat template never knows, being a page rendered inside
 * the app.
 *
 * The brief is the same in all of them, so the line says only what is true
 * everywhere — I do not know — and never why. Naming a cause ("the failure
 * above is what would have told me") reads as a deduction, and an agent that
 * catches the app deducing wrong about its own state has reason to discount
 * everything else in the brief.
 *
 * What matters is that SOME answer is here: a brief that says "something around
 * Fused Render is broken, please fix it" and names no directory sends an agent
 * to look for an app it has no way to locate; it will guess, or ask, and both
 * cost the user the minutes this button exists to save.
 *
 * So the path is a FACT when we have it and a TASK when we do not, and the
 * order is the order people actually install this: the DMG drops
 * `Fused Render.app` into Applications, and that is where to look first. The
 * second line is the same bundle one level in — the Python the app runs, which
 * is what a fix session edits, and not something anyone would guess from the
 * .app alone.
 *
 * `brew` is here for a different question. The cask's `app` artifact moves the
 * bundle to the same place, so it does not find a NEW path; it answers who
 * MANAGES that path, which is what decides whether the fix ends in
 * `brew reinstall --cask` or in dragging a DMG over the top (`reinstall_advice`
 * splits on exactly this).
 *
 * DELIBERATELY NO `python3 -c "import fused_render"` OR `pip show`. Neither is
 * a supported way to install this, and both mislead: a bare `python3` on PATH
 * is not the interpreter inside the bundle, so it either fails or finds an
 * unrelated copy — and an agent handed that path goes and edits a copy the app
 * does not run.
 */
//
// A function, not a constant: the bundle name comes from platform/lib/flavor.ts,
// seeded after this module is evaluated.
export function findInstallCommands(): string[] {
  // Quoted: the bundle name holds a space ("Fused Render.app"). The `~` and
  // the `python3.*` glob stay outside the quotes so the shell still expands
  // them.
  const app = shellQuote(`${bundleName()}.app`);
  return [
    `ls -d /Applications/${app} ~/Applications/${app}`,
    `ls -d /Applications/${app}/Contents/Resources/lib/python3.*/fused_render   # the code a fix edits`,
    "brew list --cask fused-render   # if this answers, Homebrew manages that copy",
  ];
}

/** User data — NOT the installation, and the distinction is load-bearing: a
    reinstall replaces one and never touches the other. It holds the template
    registry, which is itself one of the four failures here (§42). */
export function userDataDir(): string {
  return flavorUserDataDir();
}

/** This session's log. Per-pid in the persistent log home (fused_render/logs.py:
    `~/Library/Logs/fused-render/` on macOS, where Console.app lists it;
    `~/.fused-render/logs/app/` on Linux), so it is a glob rather
    than a path, and `-t` puts the live one first. `find` with a QUOTED pattern,
    not a shell glob: zsh (the macOS default) aborts the whole line on an
    unmatched glob (`NOMATCH`), so naming both homes as globs listed nothing
    on either platform. `find` just skips the home that is absent.
    It used to live in the system temp dir, which macOS clears — the log of a
    crash was gone by the time anyone looked for it. */
export const LOG_LIST_COMMAND =
  "find ~/Library/Logs/fused-render ~/.fused-render/logs/app -name 'fused-render-*.log' 2>/dev/null | xargs ls -t 2>/dev/null | head -3";

/** The "where to look" section of the agent brief. */
function whereToLook(ctx: TroubleContext): string[] {
  const lines = ["Where to look on this machine:"];
  if (ctx.install_root) {
    lines.push(`- The installed app: ${ctx.install_root}`);
  } else {
    lines.push(
      "- I do not know where the app is installed, and little else here is",
      "  actionable without it. Find it first, and say which command answered:"
    );
    findInstallCommands().forEach((cmd) => lines.push(`    ${cmd}`));
  }
  lines.push(
    `- Settings, the template registry and the staged core templates: ${userDataDir()}`,
    "  (a different place from the installation — a reinstall does not touch it)",
    `- This session's log: ${LOG_LIST_COMMAND}`,
    ""
  );
  return lines;
}

/** The block behind "Copy Claude Code instructions".
 *
 * A DIFFERENT DOCUMENT from `troubleReport`, and the difference is the reader.
 * The report describes a problem to a person: here is what broke, here is which
 * copy of the app it broke in. This is a brief for an agent that can act — it
 * states the goal, names the checks worth running first, and says what "fixed"
 * looks like, because a prompt that only pastes an error gets a guess back.
 *
 * The steps are per-case, since the useful first command is different for each:
 * there is no point asking an agent to check PATH when the CLI is installed and
 * simply signed out.
 */
export function troubleInstructions(ctx: TroubleContext): string {
  const kind = troubleKind(ctx.error, ctx.backend);
  const copilot = ctx.backend === "copilot";
  const codex = ctx.backend === "codex";
  const gemini = ctx.backend === "gemini";
  const opencode = ctx.backend === "opencode";
  const cursor = ctx.backend === "cursor";
  const steps: Record<TroubleKind, string[]> = {
    notfound: cursor
      ? [
        "Check whether the CLI exists and where: `which cursor-agent`, and look in ~/.local/bin, /opt/homebrew/bin and /usr/local/bin.",
        `If it is missing, install it: \`${CURSOR_INSTALL_COMMAND}\`.`,
        "If it exists but the app cannot see it, the app's PATH is the problem — a GUI app on macOS does not inherit a shell's PATH. Say which shell profile sets it and what the app would need instead.",
        `Confirm with \`cursor-agent --version\`, then tell me to quit ${displayName()} and reopen it.`,
      ]
      : opencode
      ? [
        "Check whether the CLI exists and where: `which opencode`, and look in ~/.opencode/bin, ~/.npm-global/bin, /opt/homebrew/bin, /usr/local/bin, ~/.local/bin and ~/.bun/bin.",
        `If it is missing, install it: \`${OPENCODE_INSTALL_COMMAND}\`.`,
        "If it exists but the app cannot see it, the app's PATH is the problem — a GUI app on macOS does not inherit a shell's PATH. Say which shell profile sets it and what the app would need instead.",
        `Confirm with \`opencode --version\`, then tell me to quit ${displayName()} and reopen it.`,
      ]
      : gemini
      ? [
        "Check whether the CLI exists and where: `which gemini`, and look in ~/.npm-global/bin, /opt/homebrew/bin, /usr/local/bin and ~/.local/bin.",
        `If it is missing, install it: \`${GEMINI_INSTALL_COMMAND}\`.`,
        "If it exists but the app cannot see it, the app's PATH is the problem — a GUI app on macOS does not inherit a shell's PATH. Say which shell profile sets it and what the app would need instead.",
        `Confirm with \`gemini --version\`, then tell me to quit ${displayName()} and reopen it.`,
      ]
      : codex
      ? [
        "Check whether the CLI exists and where: `which codex`, and look in ~/.npm-global/bin, /opt/homebrew/bin, /usr/local/bin and ~/.local/bin.",
        `If it is missing, install it: \`${CODEX_INSTALL_COMMAND}\`.`,
        "If it exists but the app cannot see it, the app's PATH is the problem — a GUI app on macOS does not inherit a shell's PATH. Say which shell profile sets it and what the app would need instead.",
        `Confirm with \`codex --version\`, then tell me to quit ${displayName()} and reopen it.`,
      ]
      : copilot
      ? [
        "Check whether the CLI exists and where: `which copilot`, and look in ~/.local/bin and /opt/homebrew/bin.",
        "If it is missing, install GitHub Copilot CLI the way its docs say for this platform.",
        "If it exists but the app cannot see it, the app's PATH is the problem — a GUI app on macOS does not inherit a shell's PATH. Say which shell profile sets it and what the app would need instead.",
        `Confirm with \`copilot --version\`, then tell me to quit ${displayName()} and reopen it.`,
      ]
      : [
        "Check whether the CLI exists and where: `which claude`, and look in ~/.local/bin and /opt/homebrew/bin.",
        "If it is missing, install it: `curl -fsSL https://claude.ai/install.sh | bash`.",
        "If it exists but the app cannot see it, the app's PATH is the problem — a GUI app on macOS does not inherit a shell's PATH. Say which shell profile sets it and what the app would need instead.",
        `Confirm with \`claude --version\`, then tell me to quit ${displayName()} and reopen it.`,
      ],
    login: cursor
      ? [
        "Confirm the CLI runs: `cursor-agent --version`.",
        "Sign in: run `cursor-agent login` and finish it in the browser (or export a `CURSOR_API_KEY`). `cursor-agent status` shows who is signed in.",
        `Confirm the session works, then tell me to retry in ${displayName()}.`,
      ]
      : opencode
      ? [
        "Confirm the CLI runs: `opencode --version`.",
        "Sign in: run `opencode auth login`, pick a provider and paste its API key — or load a local model in the app, which needs no account at all. `opencode auth list` shows what is connected.",
        `Confirm the session works, then tell me to retry in ${displayName()}.`,
      ]
      : gemini
      ? [
        "Confirm the CLI runs: `gemini --version`.",
        "Sign in: run `gemini`, pick a sign-in method (`/auth`) and finish it in the browser. An exported `GEMINI_API_KEY` works for new chats, but resuming a chat needs the method picked once in `gemini` (the CLI refuses `session/load` without it).",
        `Confirm the session works, then tell me to retry in ${displayName()}.`,
      ]
      : codex
      ? [
        "Confirm the CLI runs: `codex --version`.",
        "Sign in: run `codex login --device-auth`, open the page it prints and enter the one-time code — or `codex login` to sign in with ChatGPT in the browser.",
        `Confirm the session works, then tell me to retry in ${displayName()}.`,
      ]
      : copilot
      ? [
        "Confirm the CLI runs: `copilot --version`.",
        "Sign in: run `copilot`, then `/login`, and complete it in the browser — or sign in with `gh auth login` using a GitHub account that has Copilot access.",
        `Confirm the session works, then tell me to retry in ${displayName()}.`,
      ]
      : [
        "Confirm the CLI runs: `claude --version`.",
        "Sign in: run `claude auth login` and complete it in the browser.",
        `Confirm the session works, then tell me to retry in ${displayName()}.`,
      ],
    limit: [
      "Confirm this is a plan limit rather than a fault — the message should say when it resets.",
      "Tell me when it resets and whether anything else is worth doing in the meantime.",
      "Do not change any configuration for this: nothing is broken.",
    ],
    raw: [
      "Work out what this error is actually about before changing anything.",
      `If the app's own server is what failed (a fetch error, a 5xx, a refused connection), check whether ${displayName()} is still running and read the log named above before assuming the app itself is broken.`,
      "If it names a path, check whether that path exists and is writable.",
      "Tell me the smallest change that would fix it, and what to check afterwards.",
    ],
  };
  const lines = [
    `I am using ${displayName()} (a local file explorer / app builder) and something`,
    "around it is broken. Please diagnose and fix it on this machine.",
    "",
    `What the app was doing: ${ctx.what}`,
    "",
    // Same rule as `troubleReport`'s (R1-3): a failure with nothing verbatim
    // behind it reports no error section rather than a heading over
    // "(no message)". An agent reading that learns nothing and may well go
    // looking for the literal string.
    ...(String(ctx.error || "").trim()
      ? ["The exact error it reported:", String(ctx.error).trim(), ""]
      : ["It reported no error message of its own.", ""]),
  ];
  const facts: string[] = [];
  if (ctx.version) facts.push(`${displayName()} version: ${ctx.version}`);
  if (ctx.install_root) facts.push(`${displayName()} is installed at: ${ctx.install_root}`);
  if (ctx.platform) facts.push(`Platform: ${ctx.platform}`);
  if (ctx.python) facts.push(`Python: ${ctx.python}`);
  if (facts.length) lines.push(...facts, "");
  lines.push(...whereToLook(ctx));
  lines.push("Please:");
  steps[kind].forEach((step, i) => lines.push(`${i + 1}. ${step}`));
  lines.push(
    "",
    "Explain what you find in plain language before you change anything, and tell",
    "me what to check in the app once you are done."
  );
  return lines.join("\n");
}

// -- The template registry, which fails PARTIALLY -----------------------------
//
// A `~/.fused-render` registry that will not parse does NOT leave a file with no
// views: the built-in registry still matches, so `.csv` still previews and only
// the USER's own bindings quietly stop applying. That is the reported symptom —
// "apps aren't rendering properly" — and it is invisible by construction,
// because what the user sees is the app working slightly wrong rather than
// failing.
//
// So the fallback card (a file with NO view at all) is not enough on its own: it
// only fires in the total case. The partial case needs to be announced, and
// announced ONCE — the error rides every stat, so a card per file would be a
// card on every click for as long as the registry stays broken.
const announced = new Set<string>();

/** The sticky registry toast's whole lifecycle, in one place.
 *
 * IT LIVES HERE RATHER THAN IN THE COMPONENT because it is a state machine
 * with three transitions and no rendering, and the two bugs it has already had
 * were both in the transitions: an ungated push (a toast on a file that had a
 * better answer beside it) and an overwritten id (a second kind of broken
 * pushing a new toast while the first stayed on screen for good). A component
 * effect is not a testable place to keep three transitions.
 *
 * The rules, in the order they are checked:
 *
 *  1. NO ERROR — the registry parses again, so whatever claim is up is now
 *     false: dismiss it, and forget the message so the same fault arriving
 *     later is announced again rather than reading as a fix that held.
 *  2. NOT ANNOUNCEABLE — this file has a better answer beside it, so say
 *     nothing AND leave any existing toast alone. Walking onto a file with no
 *     view must not take down a claim that is still true.
 *  3. ALREADY SAID — the error rides every stat; saying it once is the point.
 *  4. A DIFFERENT ERROR SUPERSEDES the old one. The registry has one state at a
 *     time, so the previous toast is stale by definition and comes down as the
 *     new one goes up. Without this the two stack, and only the newer is ever
 *     dismissed.
 */
export function syncRegistryToast(
  message: string,
  announceable: boolean,
  io: { push: () => number; dismiss: (id: number) => void }
): void {
  const text = String(message || "").trim();
  if (!text) {
    if (outstandingToast !== null) {
      io.dismiss(outstandingToast);
      outstandingToast = null;
      resetAnnouncedTemplateErrors();
    }
    return;
  }
  if (!announceable) return;
  if (!shouldAnnounceTemplateError(text)) return;
  if (outstandingToast !== null) io.dismiss(outstandingToast);
  outstandingToast = io.push();
}

/** The toast currently claiming the registry is broken, if any. Module state
    because the toast outlives any one view: it is pushed while looking at one
    file and is still up several files later, which is the point of it. */
let outstandingToast: number | null = null;

/** Whether this registry error still needs saying, marking it said.
 *
 * Keyed on the MESSAGE rather than on the path: one broken registry produces
 * one error text across every file in the app, and the user needs to hear about
 * the registry once, not about each file that noticed it. Editing the registry
 * to a NEW kind of broken is a new message and is therefore said again, which
 * is right — that is a different mistake.
 *
 * Module state, so it resets on reload. A fault the user has fixed should not
 * stay quiet because a previous session already mentioned it.
 */
export function shouldAnnounceTemplateError(message: string): boolean {
  const key = String(message || "").trim();
  if (!key || announced.has(key)) return false;
  announced.add(key);
  return true;
}

/** Test seam — the set is module state and suites share a module. */
export function resetAnnouncedTemplateErrors(): void {
  announced.clear();
  outstandingToast = null;
}
