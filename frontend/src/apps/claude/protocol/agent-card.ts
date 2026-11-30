// What a subagent card says, as pure data (Part 3). ONE status source of truth:
// the task registry's record when there is one, else the call's own status.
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
  running: boolean;
}

function statusOf(seg: ToolSegment, rec: TaskRecord | null): string {
  if (rec) return String(rec.status);
  if (seg.status === "ok") return "completed";
  if (seg.status === "error") return "failed";
  if (seg.status === "running") return "running";
  return "unknown";
}

const TONE: Record<string, AgentTone> = {
  running: "running",
  pending: "running",
  paused: "running",
  completed: "done",
  failed: "failed",
};
const WORD: Record<string, string> = {
  running: "Running",
  pending: "Starting",
  paused: "Paused",
  completed: "Finished",
  failed: "Failed",
  killed: "Stopped",
};

function latestProgress(children: readonly (Segment | null | undefined)[] | undefined, cwd?: string | null): string {
  const list = children ?? [];
  for (let i = list.length - 1; i >= 0; i--) {
    const c = list[i];
    if (!c) continue;
    if (c.kind === "tool") return toolRowLabel(c as ToolSegment, { cwd }).text;
    if (c.kind === "thinking") return thinkingRowLabel(c.text, false);
    const t = agentResultLine((c as { text?: unknown }).text);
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
  else detail = agentResultLine(seg.output) || (rec?.error ? agentResultLine(rec.error) : "") || (rec?.summary ? agentResultLine(rec.summary) : "");
  const badge = tone === "failed" || key === "killed" ? word : "";
  if (!detail) detail = badge.toLowerCase();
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
    running,
  };
}
