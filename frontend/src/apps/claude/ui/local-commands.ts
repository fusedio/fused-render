// WHAT A LOCAL SLASH COMMAND DOES, decided as a pure function (SPEC C-1) so the
// refusals can be read and tested at the desk. `ClaudeChat.onLocalCommand`
// carries the verdict out: an action it performs, or a refusal it shows with
// `notify` while the composer keeps the words.
import { LOCAL_COMMANDS, type ClassifiedCommand } from "../protocol/commands";
import { parseWorktreeCommand } from "../protocol/worktrees";
import { agentLabel, capsOf, effortsForModel, modelLabelsOf, modelsOf } from "@platform/lib/agent-backends";

/** `/model <name>`'s argument as a model value: a shortlist id or its label
 *  (any case) off the AGENT's catalog row (docs/COPILOT_BACKEND.md D11), or a
 *  full model id passed through as typed — or "". Claude's list when no
 *  agent is named, which is the static row until the catalog lands. */
export function localModelArg(arg: string, backend = "claude"): string {
  const want = arg.trim().toLowerCase();
  if (!want) return "";
  const labels = modelLabelsOf(backend);
  const short = modelsOf(backend).find((m) => m === want || (labels[m] ?? "").toLowerCase() === want);
  if (short) return short;
  // OpenCode's ids are `provider/model` (docs/OPENCODE_BACKEND.md D7), so a
  // single `/` is allowed between two plain segments.
  const full = rawModelIds(backend) ? /^[a-z][a-z0-9.-]+(?:\/[a-z0-9][a-z0-9.-]*)?$/ : /^claude-[a-z0-9.-]+$/;
  return full.test(want) ? want : "";
}

/** The agents whose full model ids are the provider's own, any shape
 *  ("gpt-5.4", "gpt-6-luna", "gemini-2.5-pro", "anthropic/claude-sonnet-5-5")
 *  — not Claude's `claude-…` ones. */
function rawModelIds(backend: string | undefined): boolean {
  return backend === "copilot" || backend === "codex" || backend === "gemini" || backend === "opencode"
    || backend === "cursor";
}

/** `/effort <level>`'s argument as a pill value, or "" — one of the levels
 *  the chat's CURRENT MODEL takes (`effortsForModel`; the agent's whole
 *  list when no model is named). */
export function localEffortArg(arg: string, backend = "claude", model?: string): string {
  const want = arg.trim().toLowerCase();
  return effortsForModel(backend, model).includes(want) ? want : "";
}

const hint = (name: string) => LOCAL_COMMANDS.find((c) => c.name === name)?.hint ?? "";

export type LocalPlan =
  | { do: "clear" }
  | { do: "tasks" }
  | { do: "model"; value: string }
  | { do: "effort"; value: string }
  | { do: "worktree"; name?: string }
  | { do: "remote-control"; name: string }
  | { refuse: string };

export interface LocalContext {
  /** A worktree menu is mounted AND has said this target is in a git repo. */
  worktreeReady: boolean;
  /** Whose models `/model` and `/effort` validate against; Claude when absent. */
  backend?: string;
  /** The chat's current model: `/effort` validates against ITS levels. */
  model?: string;
  hasSession?: boolean;
  /** The pair is the host's to fix (an expert's settings, `ChatMount.settingsFixed`): `/model` and
   *  `/effort` are refused, as the pills are disabled. */
  settingsFixed?: boolean;
}

export function planLocalCommand(cmd: ClassifiedCommand, ctx: LocalContext): LocalPlan {
  switch (cmd.name) {
    case "clear":
    case "help":
    case "tasks":
      // No background tasks to show for an agent without them (§7 `bg_tasks`).
      if (cmd.name === "tasks" && !capsOf(ctx.backend).bg_tasks) {
        return { refuse: `${agentLabel(ctx.backend)} has no background tasks` };
      }
      // An argument here is words the reader meant to keep (a message pasted
      // after the command): refuse rather than throw them away.
      if (cmd.arg) return { refuse: `/${cmd.name} takes no argument` };
      if (cmd.name === "help") return { refuse: "/help opens the command menu" };
      return { do: cmd.name };
    case "model": {
      if (ctx.settingsFixed) return { refuse: "The model is set in the expert's settings" };
      const value = localModelArg(cmd.arg, ctx.backend);
      if (!value) {
        const full = rawModelIds(ctx.backend) ? "a full model id" : "a full claude-… model id";
        return { refuse: `Usage: /model ${hint("model")} (${modelsOf(ctx.backend).join(", ")}, or ${full})` };
      }
      return { do: "model", value };
    }
    case "effort": {
      if (ctx.settingsFixed) return { refuse: "The effort is set in the expert's settings" };
      const value = localEffortArg(cmd.arg, ctx.backend, ctx.model);
      if (!value) {
        const levels = effortsForModel(ctx.backend, ctx.model);
        if (!levels.length) return { refuse: `${ctx.model || "This model"} takes no effort level` };
        return { refuse: `Usage: /effort ${hint("effort")} (one of ${levels.join(", ")})` };
      }
      return { do: "effort", value };
    }
    case "worktree": {
      if (!capsOf(ctx.backend).worktrees) return { refuse: `${agentLabel(ctx.backend)} has no worktrees` };
      if (!ctx.worktreeReady) {
        return { refuse: "/worktree works in a chat on a file or folder inside a git repository" };
      }
      const parsed = parseWorktreeCommand(cmd.arg);
      if ("error" in parsed) return { refuse: `Usage: /worktree ${hint("worktree")}. ${parsed.error}` };
      return "name" in parsed ? { do: "worktree", name: parsed.name } : { do: "worktree" };
    }
    case "remote-control":
      if ((ctx.backend || "claude") !== "claude") {
        return { refuse: `Remote Control is a Claude Code feature, not available for ${agentLabel(ctx.backend)}` };
      }
      if (!ctx.hasSession) return { refuse: "Send a first message, then turn on Remote Control" };
      return { do: "remote-control", name: cmd.arg };
    default:
      return { refuse: `/${cmd.name} is not a local command` };
  }
}
