// The status line (T:14782-14943).
//
// ONE PLAIN SENTENCE a person who has never heard of tokens can read: what
// Claude is doing right now, in everyday words. The specifics (which command,
// which file) go in the brackets after it, and only one of them. An earlier cut
// stacked tokens, input bytes, a thinking estimate, a task count and a silence
// timer in there — a dashboard, not a status (Akshil, 2026-08-28). Everything
// that was a NUMBER is gone except the clock; what was a number is now a word.
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { cn } from "@platform/lib/utils";

import type { RunStatus, Working } from "../protocol/controller-api";
import { explicitModelLabel, isAgentTool, taskVerb } from "../protocol/tasks";
import { isExpertTool, expertToolLabel } from "../experts/tool-labels";
import type { Activity, RetryInfo, TaskRecord } from "../protocol/types";
import { AgentMark } from "@platform/ui/AgentMark";
import { useAgent } from "./agent-context";

/** T:11803 — the model's turn has no useful noun, so it gets a mood. */
export const VERBS = [
  "Thinking",
  "Pondering",
  "Vibing",
  "Noodling",
  "Brewing",
  "Simmering",
  "Mulling",
  "Percolating",
];

/** Past this many seconds of nothing new the verb itself says the wait is real,
 *  instead of appending a silence timer to a verb that still claims progress. */
const QUIET_SECS = 20;

/** T:14782-14791 — what a LIVE api_retry says. The status code picks the words,
 *  because 529 and 429 send the user looking in different places: the API is
 *  swamped and waiting helps, versus we are being throttled. Plain words, not
 *  API vocabulary. */
export function retryVerb(retry: RetryInfo, agent = "Claude"): string {
  const what =
    retry.status === 429
      ? `${agent} is busy`
      : retry.status === 529
        ? `${agent}'s servers are busy`
        : "Connection problem";
  const budget = retry.max_retries ? "/" + retry.max_retries : "";
  return what + " — retrying (" + retry.attempt + budget + ")";
}

export interface VerbStats {
  phase: string;
  activity: Activity | null;
  /** The run's background tasks (`ChatState.tasks`, SPEC T-5): while any are
   *  running the verb names them instead of a mood. */
  tasks?: readonly TaskRecord[] | null;
}

/** T:14806-14846 — the verb for a run this page owns, from the poll's phase and
 *  `activity`. `quietSecs` is how long the poll has reported nothing new. */
export function activityVerb(stats: VerbStats, thinkVerb: string, quietSecs: number, agent = "Claude"): string {
  const act = stats.activity;
  if (isSetupHook(act?.hook)) return "Running project setup";
  if (stats.phase === "compacting") return "Compacting conversation";
  if (stats.phase === "tooling") {
    const t = act?.tool;
    if (!t) return "Finishing a step";
    const streaming = !!act?.tool_input_bytes && !t.detail;
    switch (t.name) {
      case "Bash":
        return streaming ? "Preparing a command" : "Running a command";
      case "Read":
        return "Reading a file";
      case "Edit":
      case "MultiEdit":
      case "NotebookEdit":
        return "Editing a file";
      case "Write":
        return "Writing a file";
      case "Grep":
      case "Glob":
        return "Searching files";
      case "Task":
      case "Agent": {
        // The registry knows how many are running; the bare tool does not.
        const v = taskVerb(stats.tasks);
        if (v.includes("subagent")) return v;
        const ml = explicitModelLabel(t.model, t.effort);
        const tail = ml ? ` (${ml})` : "";
        if (t.streaming) return (t.subagent_type ? `Briefing ${t.subagent_type} subagent` : "Briefing a subagent") + tail;
        if (t.subagent_type) return `Running ${t.subagent_type} subagent${tail}`;
        return "Starting a subagent" + tail;
      }
      case "Skill":
        return "Loading a skill";
      case "WebFetch":
        return "Fetching a page";
      case "WebSearch":
        return "Searching the web";
      // MCP tools arrive as mcp__server__tool — the last segment is the name a
      // person would recognize; the raw id is nobody's vocabulary.
      default:
        return (
          expertToolLabel(t.name, t.detail, false) ??
          "Using " + String(t.name).split("__").pop()?.replace(/_/g, " ")
        );
    }
  }
  // Every phase below is the model itself at work; the task registry names a
  // wait only when the model is idle (no phase, or parked on an approval), so a
  // monitor that outlives the turn never mislabels a model that is thinking.
  const modelPhase = !!stats.phase && stats.phase !== "awaiting";
  const waitingOnTasks = !!act?.tasks?.length || !!taskVerb(stats.tasks);
  // A long silence is the one ambiguity worth naming: the words must say who
  // owes whom ("Waiting for a reply" read as waiting for the USER's reply,
  // Akshil, 2026-09-02).
  if (quietSecs >= QUIET_SECS && (modelPhase || !waitingOnTasks)) return `${agent} is taking longer than usual`;
  if (quietSecs >= QUIET_SECS) return "Waiting for a background command to finish";
  if (stats.phase === "requesting") return `Sending to ${agent}`;
  if (stats.phase === "composing") return `${agent} is replying`;
  if (modelPhase) return thinkVerb;
  return taskVerb(stats.tasks) || thinkVerb;
}

/** Whether `hook` (an open hook's name, `SessionStart:startup`) is the project
 *  setup the line names; any other hook leaves the verb to the phase. */
function isSetupHook(hook: string | undefined): boolean {
  return !!hook && hook.startsWith("SessionStart");
}

/** T:14848-14855 — the ONE thing that goes in the brackets beside the time.
 *  Nothing while the model itself is working: there is no useful noun for that. */
export function activityDetail(stats: VerbStats): string {
  const act = stats.activity;
  if (isSetupHook(act?.hook)) return "";
  if (stats.phase === "tooling" && act?.tool?.detail && !isExpertTool(act.tool.name)) return act.tool.detail;
  return "";
}

export interface WorkingLineProps {
  working: Working;
  status: RunStatus;
  onStop?: () => void;
  /** Send the running foreground Bash call or subagent to the background (Ctrl+B). Absent = not offered. */
  onBackground?: () => void;
  /** `ChatState.tasks` — the run's background tasks, for the verb. */
  tasks?: readonly TaskRecord[] | null;
  /** A fixed verb in place of the phase-derived one (the subagent peek's "Working"). */
  label?: string;
  /** Read-only: no background or stop buttons (the subagent peek has no run to control). */
  readOnly?: boolean;
  /** Test seam. */
  now?: () => number;
}

/** A running foreground Bash call or subagent (`Agent`, or its older name
 *  `Task`) can be sent to the background, only on a run this page owns. The
 *  shell or subagent only exists once the CLI's `task_started` for that
 *  tool_use_id has landed (in auto mode the safety classifier runs first), and
 *  a request before that is refused with `backgrounded: false` — so a matching
 *  running, not yet backgrounded task is required. */
export function backgroundable(working: Working, status: RunStatus, tasks?: readonly TaskRecord[] | null): boolean {
  const tool = working.activity?.tool;
  return (
    !working.external &&
    status !== "stopping" &&
    working.phase === "tooling" &&
    !!tool &&
    (tool.name === "Bash" || isAgentTool(tool.name)) &&
    !!tool.id &&
    !!tasks?.some((t) => t.tool_use_id === tool.id && t.status === "running" && !t.backgrounded)
  );
}

/** The chat the user last clicked or focused, and the chats whose working line
 *  currently claims Ctrl+B — together they pick the target of a loose keypress. */
let lastChatRoot: Element | null = null;
const claimants = new Set<Element>();
let trackerInstalled = false;
function installChatRootTracker() {
  if (trackerInstalled) return;
  trackerInstalled = true;
  const note = (ev: Event) => {
    lastChatRoot = (ev.target as Element | null)?.closest?.(".chat-root") ?? lastChatRoot;
  };
  document.addEventListener("pointerdown", note, true);
  document.addEventListener("focusin", note, true);
}
/** Test-only: forget the recorded interaction and every claimant. */
export function __resetBackgroundKeyState() {
  lastChatRoot = null;
  claimants.clear();
}

export function WorkingLine({ working, status, onStop, onBackground, tasks, label, readOnly, now = Date.now }: WorkingLineProps) {
  const agent = useAgent();
  const rootRef = useRef<HTMLDivElement>(null);
  const canBackground = !readOnly && !!onBackground && agent.backend === "claude" && backgroundable(working, status, tasks);
  const bgRef = useRef(onBackground);
  useLayoutEffect(() => {
    bgRef.current = onBackground;
  }, [onBackground]);
  // Ctrl+B, claimed only while the button would render. A key aimed inside this
  // chat is ours; a loose one (body/html/null) goes to the chat last clicked or
  // focused, or to the only chat that could take it.
  useEffect(() => {
    if (!canBackground) return;
    installChatRootTracker();
    const root = rootRef.current?.closest(".chat-root") ?? null;
    if (root) claimants.add(root);
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key.toLowerCase() !== "b" || !ev.ctrlKey || ev.metaKey || ev.altKey || ev.shiftKey || ev.defaultPrevented) return;
      const t = ev.target as Node | null;
      const loose = !t || t === document.body || t === document.documentElement;
      if (!loose) {
        if (!root || !root.contains(t)) return;
      } else {
        const last = lastChatRoot && lastChatRoot.isConnected ? lastChatRoot : null;
        const mine = !!root && root === last;
        const sole = !(last && claimants.has(last)) && claimants.size === 1;
        if (!mine && !sole) return;
      }
      ev.preventDefault();
      bgRef.current?.();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      if (root) claimants.delete(root);
    };
  }, [canBackground]);
  // One mood per line, drawn when it appears rather than per second.
  const thinkVerb = useRef(VERBS[Math.floor(Math.random() * VERBS.length)]);
  // When the poll last told us something NEW. The stream rows carry no clock,
  // so this is the page's own: a line whose facts have not moved for a while
  // says so, instead of letting the timer imply progress.
  const lastKey = useRef("");
  const lastChange = useRef(now());
  // A running task's progress (a monitor line, a subagent's usage) is news too.
  const key = JSON.stringify([
    working.tokens,
    working.phase,
    working.retry,
    working.activity,
    (tasks ?? []).map((t) => [t.id, t.status, t.events, t.usage?.tool_uses ?? 0]),
  ]);
  if (key !== lastKey.current) {
    lastKey.current = key;
    lastChange.current = now();
  }

  // BOTH writers of this line are timers, and a browser clamps timers hard in a
  // hidden or occluded window — so they stall together and the line keeps
  // whatever second it last drew ("the clock stopped but the run didn't"). One
  // draw on the way back is the whole repair: `secs` is recomputed from
  // `startedAt` every draw, never incremented, so it snaps to the truth.
  const [, tick] = useState(0);
  useEffect(() => {
    const redraw = () => tick((n) => n + 1);
    const timer = window.setInterval(redraw, 1000);
    const onVis = () => {
      if (!document.hidden) redraw();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, []);

  const stopping = status === "stopping";
  // A run owned by another tab or host: no process here to kill, and a "stop"
  // that quietly did nothing would be the worst control on the page (D415).
  // …except the card watch's own line (`Working.cardWait`: a reply ended with
  // a background task still running, and that task's card is open): external,
  // so no Stop, but the line says what it is actually waiting for.
  const fixedVerb = working.external && !working.cardWait ? "Running outside this app" : "";
  const stoppable = !working.external && !readOnly;
  const secs = Math.round((now() - working.startedAt) / 1000);
  const quiet = Math.round((now() - lastChange.current) / 1000);
  const stats: VerbStats = { phase: working.phase, activity: working.activity, tasks: tasks ?? null };

  const verb =
    (label
      ? label
      : stopping
      ? "Stopping"
      : fixedVerb
        ? fixedVerb
        : // A live retry outranks every phase but the user's own stop: it is the
          // only one of these that explains why nothing is happening.
          working.retry
          ? retryVerb(working.retry, agent.label)
          : working.phase === "awaiting"
            ? "Waiting for your approval"
            : activityVerb(stats, thinkVerb.current, quiet, agent.label)) + "…";

  const parts = [secs + "s"];
  const detail = stopping || fixedVerb ? "" : activityDetail(stats);
  if (detail) parts.push(detail);

  return (
    <div
      className={cn("turn", "working", !stopping && working.phase === "awaiting" && "awaiting")}
      role="status"
      ref={rootRef}
    >
      {/* The pulsing spark is the Claude mark now, not a `✻` (#5/#15) — the
          same shape the assistant avatar and the header draw. */}
      <span className="star" aria-hidden="true">
        <AgentMark backend={agent.backend} size={0.9} />
      </span>
      <span className="verb">{verb}</span>
      <span className="meta">{" (" + parts.join(" · ") + ")"}</span>
      {canBackground ? (
        <button type="button" className="stop background" title={
            isAgentTool(working.activity?.tool?.name ?? "")
              ? "Send this subagent to the background (Ctrl+B)"
              : "Send this command to the background (Ctrl+B)"
          } onClick={onBackground}>
          background
        </button>
      ) : null}
      {stoppable ? (
        <button
          type="button"
          className="stop"
          title="Stop this turn"
          disabled={stopping}
          onClick={onStop}
        >
          stop
        </button>
      ) : null}
    </div>
  );
}

export default WorkingLine;
