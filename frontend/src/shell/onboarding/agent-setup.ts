// The Agent step's RULES, apart from its drawing (AgentStep.tsx): what each
// agent's health snapshot says about it (one of a handful of row states),
// the words each state is drawn with, what the picked agent's one button does
// next, and which stage status a snapshot is worth. Pure functions over the
// same health snapshot Preferences reads (`useAgentSetup`,
// platform/lib/claude-setup), plus the two reads the step's DETECTION makes
// (`detectAgent`, `recheckAgent`) that the shared hook cannot.
import { agentLabel } from "@platform/lib/agent-backends";
import { getJson, postJson, type ClaudeHealth, type ClaudeInstallStatus } from "@platform/lib/api";
import {
  agentAccountLine,
  agentIssues,
  CLAUDE_BIN_ENV,
  CODEX_BIN_ENV,
  COPILOT_BIN_ENV,
  CURSOR_BIN_ENV,
  GEMINI_BIN_ENV,
  OPENCODE_BIN_ENV,
  type ClaudeIssue,
} from "@platform/lib/claude-health";

import type { StageStatus } from "./progress";
import { signedInHint } from "./ToolsStep";

/** The six agents, in the order the step lists them before (and within) the
 *  opening's sort: ready first, then installed, then the rest. */
export const AGENT_ORDER = ["claude", "codex", "copilot", "gemini", "cursor", "opencode"] as const;
export type AgentId = (typeof AGENT_ORDER)[number];

export function isAgentId(id: string | null | undefined): id is AgentId {
  return (AGENT_ORDER as readonly string[]).includes(id ?? "");
}

/** The account each agent signs in with: what a not-installed row and its
 *  install line say it needs, so the choice is made by what the person
 *  already pays for. */
export const AGENT_PLAN: Record<AgentId, string> = {
  claude: "Claude Pro or Max",
  codex: "a ChatGPT plan",
  copilot: "GitHub Copilot",
  gemini: "a Google account",
  cursor: "a Cursor account",
  opencode: "any provider, or a local model",
};

// The PRODUCT's name, which is what a person installs and signs in to:
// `agentLabel` is the short word the pickers use ("Claude", "Gemini",
// "Cursor"), and "Installing Claude" names something nobody downloads. The
// same split Preferences makes (shell/settings/ai.tsx HEALTH_NAME). An agent
// this map does not know reads by its catalog label.
const PRODUCT_NAME: Record<AgentId, string> = {
  claude: "Claude Code",
  codex: "Codex",
  copilot: "Copilot",
  gemini: "Gemini CLI",
  cursor: "Cursor CLI",
  opencode: "OpenCode",
};

/** The override each agent's health reads (claude-health's `*_BIN_ENV`). */
const BIN_ENV: Record<AgentId, string> = {
  claude: CLAUDE_BIN_ENV,
  codex: CODEX_BIN_ENV,
  copilot: COPILOT_BIN_ENV,
  gemini: GEMINI_BIN_ENV,
  cursor: CURSOR_BIN_ENV,
  opencode: OPENCODE_BIN_ENV,
};

/** What pressing Sign in does, per agent, in one line: claude-health's
 *  `SETUP_WORDS[*].signIn` cut to fit the line under the list. */
const SIGN_IN_LINE: Record<AgentId, string> = {
  claude: "Sign in opens your browser, and Claude Code finishes on its own.",
  codex: "Sign in shows a one-time code to enter on OpenAI's page.",
  copilot: "Sign in opens GitHub in your browser. A gh sign-in counts too.",
  gemini: "Sign in opens Google in your browser. A GEMINI_API_KEY counts too.",
  cursor: "Sign in opens your Cursor account in the browser.",
  opencode: "Sign in is `opencode auth login` in a terminal: pick a provider.",
};

/** Agents whose sign-in is an interactive command (a provider picker, a
 *  pasted key) that only a terminal can host: the command to run. The
 *  server's own sign-in for these runs it under a pty nobody in the wizard
 *  can see or type into (fused_render/opencode_login.py), so the step never
 *  starts it — it shows the command and re-checks. */
export const TERMINAL_SIGN_IN: Partial<Record<AgentId, string>> = {
  opencode: "opencode auth login",
};

export function agentName(id: string): string {
  return isAgentId(id) ? PRODUCT_NAME[id] : agentLabel(id);
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

/**
 * One agent's health, WHATEVER ITS SWITCH SAYS. `GET /api/<agent>/health`
 * answers a switched-off agent from the disk cache or with `null` (D17: a
 * config read never spawns it), and the shared hook stops there — so a
 * switched-off agent with no cache read as "not installed" to this step.
 * A `null` here is followed by one measure, the refresh with `even_if_off`
 * (the server's opt-in for exactly this step; COPILOT D17 leaves onboarding
 * ungated), so a fresh cache still costs no spawn.
 */
export async function detectAgent(id: AgentId): Promise<ClaudeHealth | null> {
  const h = await getJson<ClaudeHealth | null>(`/api/${id}/health`);
  return h ?? recheckAgent(id);
}

/** "Check again" for one agent: a forced re-measure, switch on or off. */
export function recheckAgent(id: AgentId): Promise<ClaudeHealth | null> {
  return postJson<ClaudeHealth | null>(`/api/${id}/health/refresh`, { even_if_off: true });
}

/** The newer of two snapshots of the same agent (by `checked_at`): the hook's
 *  after an install or a sign-in it watched, the step's own after a detection
 *  or a Check again. */
export function newer(a: ClaudeHealth | null | undefined, b: ClaudeHealth | null | undefined): ClaudeHealth | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return (b.checked_at ?? 0) > (a.checked_at ?? 0) ? b : a;
}

// ---------------------------------------------------------------------------
// States
// ---------------------------------------------------------------------------

/** What a row can be. `checking`: no answer yet. `unknown`: the read itself
 *  failed (never a finding, so never "not installed"). `unconfirmed`:
 *  installed, but it would not say whether it is signed in (`signed_in:
 *  null`). `override`: the `*_BIN` setting points at nothing runnable.
 *  `broken`: found, but it will not answer. */
export type AgentState =
  | "checking"
  | "unknown"
  | "ready"
  | "signed-out"
  | "unconfirmed"
  | "outdated"
  | "broken"
  | "override"
  | "missing";

/** Installed, new enough and signed in. THE SERVER'S RULE for a complete
 *  `agent` stage (shell/onboarding.py observe: runnable, not outdated,
 *  `signed_in is True`), so the wizard's word and the server's never flap. */
export function isReady(h: ClaudeHealth | null | undefined): boolean {
  return !!h && h.found && !h.broken && !h.outdated && h.signed_in === true;
}

export function stateOf(h: ClaudeHealth | null | undefined, answered: boolean): AgentState {
  if (!answered) return "checking";
  if (!h) return "unknown";
  if (!h.found) return h.source === "override" ? "override" : "missing";
  if (h.broken) return "broken";
  if (h.outdated) return "outdated";
  if (h.signed_in === true) return "ready";
  return h.signed_in === false ? "signed-out" : "unconfirmed";
}

/** The opening's sort: ready, then installed and one step away (signed out,
 *  outdated, unconfirmed), then everything else. */
export function tierOf(state: AgentState): 0 | 1 | 2 {
  if (state === "ready") return 0;
  return state === "signed-out" || state === "outdated" || state === "unconfirmed" ? 1 : 2;
}

/** `/Users/me/x` → `~/x` (and the Linux / Windows homes), for a path in a
 *  line that has room for little. */
export function shortPath(p: string | null | undefined): string {
  if (!p) return "an unknown path";
  return p.replace(/^(\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)/, "~");
}

function version(h: ClaudeHealth): string {
  return h.version ? `v${h.version}` : "version unknown";
}

/** Who the agent is signed in as, compactly: the best of email, login and
 *  org, then the plan ("you@example.com · Max"). An account with none of
 *  those (an API key, OpenCode's local models) is worded as Preferences words
 *  it (`agentAccountLine`), without its full stop. */
export function accountLine(h: ClaudeHealth | null | undefined, id: AgentId): string | null {
  if (!h || h.signed_in !== true) return null;
  const a = h.account;
  if (!a) return "Signed in";
  const who = a.email || a.login || a.org;
  const plan = a.plan || a.planType;
  if (who) {
    return plan ? `${who} · ${plan.charAt(0).toUpperCase()}${plan.slice(1)}` : who;
  }
  const line = agentAccountLine(h, id, signedInHint);
  return line ? line.replace(/\.$/, "") : "Signed in";
}

/** A row's one-line detail beside the name: for a ready agent the account
 *  alone (being in the Ready group says the rest), for the others the state
 *  in a word or two. `full` is the whole finding, for the row's tooltip. */
export function rowDetail(
  state: AgentState,
  h: ClaudeHealth | null | undefined,
  id: AgentId,
): { text: string; full: string; alarm: boolean } {
  const full = detailOf(state, h, id);
  const words: Record<AgentState, string> = {
    checking: "Checking…",
    unknown: "Couldn't check",
    ready: accountLine(h, id) ?? "Signed in",
    "signed-out": "Signed out",
    unconfirmed: "Sign-in unknown",
    outdated: h ? `Outdated · ${version(h)}` : "Outdated",
    broken: "Not working",
    override: "Not working",
    missing: "Not installed",
  };
  return { text: words[state], full, alarm: state === "broken" || state === "override" };
}

/** The row's next move in one word, for its small button: what the screen's
 *  primary would do for it (`moveOf`). */
export function rowMoveWord(m: Move): string {
  if (m.kind === "install") return m.label.startsWith("Reinstall") ? "Fix" : "Install";
  if (m.kind === "update") return "Update";
  if (m.kind === "login") return "Sign in";
  return "Check";
}

/** The whole finding, as one line: what a row's tooltip shows. */
export function detailOf(state: AgentState, h: ClaudeHealth | null | undefined, id: AgentId): string {
  switch (state) {
    case "checking":
      return "Checking…";
    case "unknown":
      return "Couldn't check";
    case "missing":
      return `Not installed · uses ${AGENT_PLAN[id]}`;
    case "override":
      return `${BIN_ENV[id]} can't run`;
    case "broken":
      return "Installed · not answering";
  }
  const v = version(h!);
  if (state === "ready") return `${v} · ${accountLine(h, id)}`;
  if (state === "signed-out") return `Installed · ${v} · not signed in`;
  if (state === "outdated") return `${v} · older than ${h!.min_version}`;
  return `${v} · couldn't confirm sign-in`;
}

/** The picked agent's one line under the list: what the button will do, and
 *  what to do when it cannot — only what the rows do not already say, so a
 *  ready agent that is on gets none (`null`). `code` is drawn in mono
 *  between `text` and `tail`. */
export interface AgentLine {
  text: string;
  code?: string;
  tail?: string;
}

export function lineOf(
  state: AgentState,
  h: ClaudeHealth | null | undefined,
  id: AgentId,
  enabled: boolean,
): AgentLine | null {
  const name = agentName(id);
  switch (state) {
    case "checking":
      return null;
    case "unknown":
      return { text: `The app couldn't ask ${name} how it is set up. Check again.` };
    case "ready":
      // On: the row and its Default tag already say everything.
      return enabled ? null : { text: `Continue turns ${name} on and makes it the default.` };
    case "signed-out":
      return { text: SIGN_IN_LINE[id] };
    case "unconfirmed":
      return { text: `${name} didn't say whether it's signed in. Sign in from a terminal, then check again.` };
    case "outdated": {
      const issue = agentIssues(h!, id).find((i) => i.id === "outdated");
      if (issue?.action?.kind === "update") {
        return { text: `${name} ${h!.version} is older than this app needs (${h!.min_version}). Update installs the latest.` };
      }
      return issue?.command
        ? { text: `Older than ${h!.min_version}, and the app can't update this copy. Run `, code: issue.command, tail: "." }
        : { text: `Older than ${h!.min_version}. Upgrade it the way you installed it, then check again.` };
    }
    case "broken":
      return { text: `Found at ${shortPath(h!.path)}, but it doesn't answer. Reinstall puts a working copy in place.` };
    case "override":
      return { text: `${BIN_ENV[id]} points at ${shortPath(h!.path)}, which can't run. Fix or unset it, then check again.` };
    case "missing": {
      const cmd = agentIssues(h!, id).find((i) => i.id === "missing")?.command;
      return cmd
        ? { text: "Install runs ", code: cmd, tail: `. Needs ${AGENT_PLAN[id]}.` }
        : { text: `Install puts ${name} on this computer. Needs ${AGENT_PLAN[id]}.` };
    }
  }
}

/** A command the line names that the app will not run itself: the Copy
 *  link's text. */
export function manualCommand(state: AgentState, h: ClaudeHealth | null | undefined, id: AgentId): string | null {
  if (state !== "outdated" || !h) return null;
  const issue = agentIssues(h, id).find((i) => i.id === "outdated");
  return issue && issue.action?.kind !== "update" ? (issue.command ?? null) : null;
}

/** The `agent` stage for the DEFAULT agent's snapshot: complete when ready,
 *  partial when installed but not (signed out, outdated, or it could not be
 *  asked), pending otherwise. `null` = no snapshot yet, which says nothing. */
export function stageOf(h: ClaudeHealth | null | undefined): StageStatus | null {
  if (!h) return null;
  if (isReady(h)) return "complete";
  return h.found && !h.broken ? "partial" : "pending";
}

// ---------------------------------------------------------------------------
// The one button
// ---------------------------------------------------------------------------

/** The picked agent's next move, as the screen's one button. `wait`: still
 *  checking (the button is drawn, disabled). `recheck`: nothing the app can
 *  run fixes this state, so the button re-reads the health. */
export type Move =
  | { kind: "wait"; label: string; key: string }
  | { kind: "continue"; label: string; key: string }
  | { kind: "recheck"; label: string; key: string }
  | { kind: "install" | "update" | "login"; issue: ClaudeIssue; label: string; key: string };

/**
 * From the classifier Preferences uses (`agentIssues`).
 *
 * MISSING AND BROKEN GET AN INSTALL BUTTON HERE. The classifier leaves
 * `missing` without an action (Preferences shows the line to copy or Run)
 * and offers `broken` only Claude's doctor, but the agent's own install
 * endpoint (`startAgentInstall`, the hook's `act` with kind "install")
 * exists for all six: a fresh copy is the way out of "found but will not
 * run", and on a first run one button is the whole point of the screen.
 */
export function moveOf(state: AgentState, h: ClaudeHealth | null | undefined, id: AgentId): Move {
  const name = agentName(id);
  const recheck: Move = { kind: "recheck", label: "Check again", key: "check again" };
  if (state === "checking") return { kind: "wait", label: "Continue", key: "continue" };
  if (state === "ready") return { kind: "continue", label: "Continue", key: "continue" };
  if (!h) return recheck;
  const issues = agentIssues(h, id);
  if (state === "missing" || state === "broken") {
    const base = issues.find((i) => i.id === state)!;
    const label = state === "missing" ? `Install ${name}` : `Reinstall ${name}`;
    return { kind: "install", issue: { ...base, action: { kind: "install", label } }, label, key: "install" };
  }
  if (state === "outdated") {
    const issue = issues.find((i) => i.id === "outdated");
    if (issue?.action?.kind === "update") return { kind: "update", issue, label: `Update ${name}`, key: "update" };
    return recheck;
  }
  if (state === "signed-out") {
    const issue = signInIssue(h, id);
    if (issue) return { kind: "login", issue, label: "Sign in", key: "sign in" };
  }
  return recheck;
}

/** The signed-out issue, for starting a sign-in straight after an install. */
export function signInIssue(h: ClaudeHealth | null | undefined, id: AgentId): ClaudeIssue | null {
  if (!h) return null;
  return agentIssues(h, id).find((i) => i.id === "signed-out" && i.action?.kind === "login") ?? null;
}

/** Where a running install is. The record has no percentage — only the
 *  installer's latest line — so the phase is read off that line: every
 *  agent's installer opens on "Starting…" then "Downloading the installer /
 *  package", and anything after that is the install itself. */
export function installPhase(rec: ClaudeInstallStatus | null | undefined): "download" | "install" {
  const d = rec?.detail ?? "";
  return d === "" || d.startsWith("Starting") || d.startsWith("Downloading") ? "download" : "install";
}
