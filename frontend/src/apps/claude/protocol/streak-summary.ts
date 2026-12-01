// ONE LINE FOR A FINISHED STREAK OF TOOL CALLS ("Read 3 files, edited 1 file and
// ran 2 commands"). A streak is a run of consecutive tool / thinking rows not
// interrupted by prose, a card or an agent card; SegmentView draws each finished
// one as a single summary row that opens onto the individual rows.
import type { RowIconKey } from "./summaries";
import type { Segment } from "./types";

type Bucket =
  | { id: string; verb: string; noun: [string, string]; n: number; icon: RowIconKey }
  | { id: string; mcp: string; n: number; icon: RowIconKey };

const EDIT = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const SEARCH = new Set(["Grep", "Glob"]);
const SHELL = new Set(["Bash", "BashOutput"]);
const WEB = new Set(["WebFetch", "WebSearch"]);

/** `mcp__plugin_context-mode_context-mode__ctx_execute` -> `context-mode`;
 *  `mcp__fused_render__s3_read` -> `fused render`. */
export function mcpServerOf(name: string): string {
  const parts = name.split("__");
  let server = parts.length > 2 ? parts.slice(1, -1).join("__") : (parts[1] ?? "");
  server = server.replace(/^plugin_/, "");
  const half = server.length >> 1;
  if (server.length % 2 === 1 && server[half] === "_" && server.slice(0, half) === server.slice(half + 1)) {
    server = server.slice(0, half);
  }
  return server.replace(/_/g, " ");
}

function bucketOf(name: string): Bucket {
  if (name === "Read") return { id: "read", verb: "read", noun: ["file", "files"], n: 0, icon: "read" };
  if (EDIT.has(name)) return { id: "edit", verb: "edited", noun: ["file", "files"], n: 0, icon: "edit" };
  if (SEARCH.has(name)) return { id: "search", verb: "searched", noun: ["time", "times"], n: 0, icon: "search" };
  if (SHELL.has(name)) return { id: "shell", verb: "ran", noun: ["command", "commands"], n: 0, icon: "terminal" };
  if (WEB.has(name)) return { id: "web", verb: "fetched", noun: ["page", "pages"], n: 0, icon: "web" };
  if (name.startsWith("mcp__")) {
    const mcp = mcpServerOf(name);
    return { id: "mcp:" + mcp, mcp, n: 0, icon: "tool" };
  }
  return { id: "other", verb: "used", noun: ["tool", "tools"], n: 0, icon: "tool" };
}

export interface StreakParts {
  /** "Read 3 files, edited 1 file and ran 2 commands" (no failure suffix). */
  label: string;
  /** Calls in the streak that ended in an error. */
  failed: number;
  /** The icon of the most frequent bucket (first one on a tie). */
  icon: RowIconKey;
  /** Number of tool calls counted (thinking is a member, never counted). */
  tools: number;
}

export function streakParts(segments: readonly Segment[]): StreakParts {
  const buckets: Bucket[] = [];
  let failed = 0;
  let tools = 0;
  for (const seg of segments) {
    if (!seg || seg.kind !== "tool") continue;
    tools++;
    if (seg.status === "error") failed++;
    const probe = bucketOf(String(seg.name || ""));
    let b = buckets.find((x) => x.id === probe.id);
    if (!b) buckets.push((b = probe));
    b.n++;
  }
  const phrases = buckets.map((b) =>
    "mcp" in b ? `used ${b.mcp}` : `${b.verb} ${b.n} ${b.n === 1 ? b.noun[0] : b.noun[1]}`,
  );
  let label = phrases.length > 1 ? phrases.slice(0, -1).join(", ") + " and " + phrases[phrases.length - 1] : (phrases[0] ?? "");
  label = label.charAt(0).toUpperCase() + label.slice(1);
  let top: Bucket | undefined;
  for (const b of buckets) if (!top || b.n > top.n) top = b;
  return { label, failed, icon: top?.icon ?? "tool", tools };
}

/** The streak's one-line label, with ` · N failed` appended when any call failed. */
export function streakSummary(segments: readonly Segment[]): string {
  const p = streakParts(segments);
  return p.failed ? `${p.label} · ${p.failed} failed` : p.label;
}
