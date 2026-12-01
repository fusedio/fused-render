// What a subagent card says, as pure data (Part 3). ONE status source of truth:
// the task registry's record when there is one, else the call's own status.
import { isSubagentSeg } from "./exchanges";
import { rowTime } from "./row-time";
import { agentResultLine, toolRowLabel, thinkingRowLabel } from "./summaries";
import { agentModelLabel } from "./tasks";
import type { Segment, TaskRecord, ToolSegment } from "./types";

export type AgentTone = "running" | "done" | "failed" | "idle";

export interface AgentCardModel {
  tone: AgentTone;
  /** Running / Finished / Failed / Stopped, "" when unknown. */
  word: string;
  title: string;
  /** Line two. */
  detail: string;
  /** Line two is an error. */
  failed: boolean;
  /** Only "Failed" / "Stopped": the dot already says running and finished, so
   *  those get no word of their own. */
  badge: string;
  /** "Sonnet", "" when the record names none. */
  model: string;
  /** The subagent type, "" for the noise-only `general-purpose`. */
  type: string;
  /** Epoch seconds the run started (for a live timer), else 0. */
  startedAt: number;
  /** "5:29 pm" once settled, else "". */
  finishedAt: string;
  /** Epoch seconds the run ended, else 0. */
  endedAt: number;
  running: boolean;
}

/** Text that is plumbing, not a result: the launch ack a background Agent call's
 *  tool_result carries, and the task-notification boilerplate that leaks the
 *  agent id. Never shown on a card. */
export function isAgentBoilerplate(text: unknown): boolean {
  const t = typeof text === "string" ? text.trim() : "";
  return /^(async agent launched|this agent's report was delivered)/i.test(t);
}

/** `agentResultLine` that refuses the boilerplate above. */
function resultLine(text: unknown): string {
  return isAgentBoilerplate(text) ? "" : agentResultLine(text);
}

/** Indexes of subagent segments that repeat an agent already drawn in the same
 *  list (same tool_use id): one agent = one card. The copy with more of its own
 *  rows wins, a non-orphan on a tie. */
export function duplicateAgentIndexes(segments: readonly (Segment | null | undefined)[]): Set<number> {
  const best = new Map<string, number>();
  const rank = (s: ToolSegment) => (Array.isArray(s.children) ? s.children.length : 0) * 2 + (s.orphan ? 0 : 1);
  segments.forEach((seg, i) => {
    if (!isSubagentSeg(seg)) return;
    const t = seg as ToolSegment;
    if (!t.id) return;
    const j = best.get(t.id);
    if (j === undefined || rank(t) > rank(segments[j] as ToolSegment)) best.set(t.id, i);
  });
  const out = new Set<number>();
  segments.forEach((seg, i) => {
    if (!isSubagentSeg(seg)) return;
    const t = seg as ToolSegment;
    if (t.id && best.get(t.id) !== i) out.add(i);
  });
  return out;
}

function statusOf(seg: ToolSegment, rec: TaskRecord | null): string {
  if (rec) return String(rec.status);
  if (seg.status === "ok") return "completed";
  if (seg.status === "error") return "failed";
  if (seg.status === "running") return "running";
  return "unknown";
}

export const TONE: Record<string, AgentTone> = {
  running: "running",
  pending: "running",
  paused: "running",
  completed: "done",
  failed: "failed",
};
export const WORD: Record<string, string> = {
  running: "Running",
  pending: "Starting",
  paused: "Paused",
  completed: "Finished",
  failed: "Failed",
  killed: "Stopped",
};

const HANDBACK = "SubagentHandback";

/** The report a foreground subagent handed back: the text of its
 *  `SubagentHandback` call (`message`; else the first string input). */
function handbackLine(children: readonly (Segment | null | undefined)[] | undefined): string {
  for (const c of children ?? []) {
    if (!c || c.kind !== "tool" || (c as ToolSegment).name !== HANDBACK) continue;
    const input = (c as ToolSegment).input;
    const o = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
    const text = typeof o.message === "string" ? o.message : Object.values(o).find((v) => typeof v === "string");
    const t = resultLine(text);
    if (t) return t;
  }
  return "";
}

function latestProgress(children: readonly (Segment | null | undefined)[] | undefined, cwd?: string | null): string {
  const list = children ?? [];
  for (let i = list.length - 1; i >= 0; i--) {
    const c = list[i];
    if (!c) continue;
    if (c.kind === "tool") {
      if ((c as ToolSegment).name === HANDBACK) continue;
      return toolRowLabel(c as ToolSegment, { cwd }).text;
    }
    if (c.kind === "thinking") return thinkingRowLabel(c.text, false);
    const t = resultLine((c as { text?: unknown }).text);
    if (t) return t;
  }
  return "";
}

export function agentCardModel(seg: ToolSegment, rec: TaskRecord | null, cwd?: string | null): AgentCardModel {
  const inp = seg.input && typeof seg.input === "object" ? (seg.input as Record<string, unknown>) : {};
  const key = statusOf(seg, rec);
  const tone = TONE[key] ?? "idle";
  const running = tone === "running";
  const word = WORD[key] ?? "";
  const title =
    (rec?.description || "").trim() ||
    String(inp.description ?? "").split("\n")[0]!.trim() ||
    String(inp.subagent_type ?? "").trim() ||
    (seg.orphan ? "Subagent (started earlier)" : "Subagent");
  let detail = "";
  if (running) detail = latestProgress(seg.children, cwd);
  else {
    // A background Agent call's own tool_result is the LAUNCH ack, not the
    // agent's result: the hand-back (the task record's last notification
    // summary) when it has arrived, else the last progress line, else nothing.
    detail =
      handbackLine(seg.children) ||
      resultLine(seg.output) ||
      (rec?.error ? resultLine(rec.error) : "") ||
      (rec?.summary ? resultLine(rec.summary) : "") ||
      latestProgress(seg.children, cwd);
  }
  const badge = tone === "failed" || key === "killed" ? word : "";
  if (!detail) detail = badge ? badge.toLowerCase() : tone === "done" ? "Done" : "";
  const rawType = String(rec?.subagent_type || inp.subagent_type || "").trim();
  const ended = rec?.ended_at ?? seg.ended ?? null;
  return {
    tone,
    word,
    title,
    detail,
    failed: tone === "failed",
    badge,
    type: rawType === "general-purpose" ? "" : rawType,
    model: rec ? agentModelLabel(rec).split(" · ")[0]! : "",
    startedAt: rec?.started_at || seg.ts || 0,
    finishedAt: !running && ended ? rowTime(ended) : "",
    endedAt: !running && typeof ended === "number" && ended > 0 ? ended : 0,
    running,
  };
}
