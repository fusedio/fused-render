// The Agent step's RULES, apart from its drawing (AgentStep.tsx): which
// agents count as ready, what the screen opens on, what the picked agent's
// one button does next, and which stage status a health snapshot is worth.
// Pure functions over the same health snapshot Preferences reads
// (`useAgentSetup`, platform/lib/claude-setup) — nothing here fetches.
import { agentLabel } from "@platform/lib/agent-backends";
import type { ClaudeHealth, ClaudeInstallStatus } from "@platform/lib/api";
import { agentIssues, type ClaudeIssue } from "@platform/lib/claude-health";

import type { StageStatus } from "./progress";

/** The six agents, in the order the step lists them: the three most people
 *  arrive with first, then the three behind the "Gemini, Cursor, OpenCode"
 *  link. */
export const AGENT_ORDER = ["claude", "codex", "copilot", "gemini", "cursor", "opencode"] as const;
export type AgentId = (typeof AGENT_ORDER)[number];

/** What the none-ready list shows before the link reveals the rest. */
export const FIRST_AGENTS: readonly AgentId[] = ["claude", "codex", "copilot"];

export function isAgentId(id: string | null | undefined): id is AgentId {
  return (AGENT_ORDER as readonly string[]).includes(id ?? "");
}

/** The account each agent signs in with — the none-ready rows' small line,
 *  so the choice is made by what the person already pays for. */
export const AGENT_PLAN: Record<AgentId, string> = {
  claude: "Claude Pro or Max",
  codex: "ChatGPT plan",
  copilot: "GitHub Copilot",
  gemini: "Google account",
  cursor: "Cursor account",
  opencode: "Any provider, or a local model",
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

/** On disk and answering. `broken` = found, but it would not say its version. */
export function isInstalled(h: ClaudeHealth | null | undefined): boolean {
  return !!h && h.found && !h.broken;
}

/** Installed, new enough and signed in. THE SERVER'S RULE for a complete
 *  `agent` stage (shell/onboarding.py observe: runnable, not outdated,
 *  `signed_in is True`), so the wizard's word and the server's never flap. */
export function isReady(h: ClaudeHealth | null | undefined): boolean {
  return isInstalled(h) && !h!.outdated && h!.signed_in === true;
}

/** The `agent` stage for the DEFAULT agent's snapshot: complete when ready,
 *  partial when installed but not (signed out, outdated, or it could not be
 *  asked), pending otherwise. `null` = no snapshot yet, which says nothing. */
export function stageOf(h: ClaudeHealth | null | undefined): StageStatus | null {
  if (!h) return null;
  if (isReady(h)) return "complete";
  return isInstalled(h) ? "partial" : "pending";
}

/** How the screen opens, from how many agents are ready on arrival. */
export type Opening = "one" | "several" | "none";

export function openingOf(ready: readonly AgentId[]): Opening {
  return ready.length === 1 ? "one" : ready.length > 1 ? "several" : "none";
}

/** The picked agent's next move, as the one button on the screen. */
export interface NextMove {
  /** What `useAgentSetup().act` is handed. */
  issue: ClaudeIssue;
  kind: "install" | "update" | "login";
  label: string;
  /** The footer's `⏎` word. */
  key: string;
}

/**
 * What the picked agent needs next, from the classifier Preferences uses
 * (`agentIssues`), or null when there is nothing the app can do (ready, or a
 * state with no repair: then the step just continues).
 *
 * MISSING GETS AN INSTALL BUTTON HERE. The classifier leaves `missing`
 * without an action — Preferences shows the install line to copy or Run —
 * but the agent's own install endpoint (`startAgentInstall`, the hook's
 * `act` with kind "install") exists for all six, and on a first run one
 * button is the whole point of the screen.
 */
export function nextMove(h: ClaudeHealth | null | undefined, id: AgentId): NextMove | null {
  if (!h) return null;
  const name = agentName(id);
  for (const issue of agentIssues(h, id)) {
    if (issue.id === "missing") {
      const label = `Install ${name}`;
      return { issue: { ...issue, action: { kind: "install", label } }, kind: "install", label, key: "install" };
    }
    if (issue.id === "outdated" && issue.action?.kind === "update") {
      return { issue, kind: "update", label: `Update ${name}`, key: "update" };
    }
    if (issue.id === "signed-out" && issue.action?.kind === "login") {
      return { issue, kind: "login", label: "Sign in", key: "sign in" };
    }
  }
  return null;
}

/** A state the app cannot repair from here (a bad FUSED_RENDER_*_BIN, a
 *  binary that will not answer), as the one plain line under the controls. */
export function blockedLine(h: ClaudeHealth | null | undefined, id: AgentId): string | null {
  if (!h) return null;
  const stuck = agentIssues(h, id).find((i) => i.id === "unusable-override" || i.id === "broken");
  return stuck ? stuck.title : null;
}

/** The signed-out issue, for starting a sign-in the step did not get from
 *  `nextMove` (straight after an install). */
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

/** Who the agent is signed in as, for the done row's small line. */
export function accountOf(h: ClaudeHealth | null | undefined): string | null {
  const a = h?.account;
  if (!a || h?.signed_in !== true) return null;
  return a.email || a.login || null;
}
