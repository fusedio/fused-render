// AGENT PEEKS — the shell's open read-only views of one subagent's transcript
// (docs: the Breakout plan, Round 10). Opened from a subagent row in the chat's
// "agents · shells" strip, drawn by `BreakoutCards`' portal.
//
// A subagent's rows already live in the parent chat's state (the Agent tool
// call's `children`), so there is no second fetch: the chat PUBLISHES its turns
// here while a peek of its session is open, and the card looks its segment up.
// Same module-store shape as `breakouts.ts`.
import { useSyncExternalStore } from "react";
import type { Segment, TaskRecord, ToolSegment } from "./protocol/types";
import type { Turn } from "./protocol/controller-api";
import { taskFor } from "./protocol/tasks";
import { agentCardModel } from "./protocol/agent-card";

export interface AgentPeekRequest {
  sessionId: string;
  file: string;
  /** The Agent tool call's id (`TaskRecord.tool_use_id`). */
  toolUseId: string;
  title: string;
  subtitle: string;
}

export interface AgentPeek extends AgentPeekRequest {
  id: string;
}

let peeks: readonly AgentPeek[] = [];
let turnsBySession: ReadonlyMap<string, readonly Turn[]> = new Map();
let tasksBySession: ReadonlyMap<string, ReadonlyMap<string, TaskRecord>> = new Map();
let seq = 0;
const listeners = new Set<() => void>();
const emit = (): void => {
  for (const l of [...listeners]) l();
};

export const getAgentPeeks = (): readonly AgentPeek[] => peeks;
export const subscribeAgentPeeks = (fn: () => void): (() => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};
export const useAgentPeeks = (): readonly AgentPeek[] =>
  useSyncExternalStore(subscribeAgentPeeks, getAgentPeeks, getAgentPeeks);

/** Open a peek and return its id; the same subagent of the same session
 *  answers with the card already open. */
export function openAgentPeek(req: AgentPeekRequest): string {
  const same = peeks.find((p) => p.sessionId === req.sessionId && p.toolUseId === req.toolUseId);
  if (same) return same.id;
  seq += 1;
  const peek: AgentPeek = { ...req, id: `agent-peek-${Date.now().toString(36)}-${seq}` };
  peeks = [...peeks, peek];
  emit();
  return peek.id;
}

export function closeAgentPeek(id: string): void {
  const gone = peeks.find((p) => p.id === id);
  if (!gone) return;
  peeks = peeks.filter((p) => p.id !== id);
  if (!peeks.some((p) => p.sessionId === gone.sessionId) && turnsBySession.has(gone.sessionId)) {
    const next = new Map(turnsBySession);
    next.delete(gone.sessionId);
    turnsBySession = next;
  }
  if (!peeks.some((p) => p.sessionId === gone.sessionId) && tasksBySession.has(gone.sessionId)) {
    const next = new Map(tasksBySession);
    next.delete(gone.sessionId);
    tasksBySession = next;
  }
  emit();
}

/** Test seam. */
export function resetAgentPeeks(): void {
  seq = 0;
  peeks = [];
  turnsBySession = new Map();
  tasksBySession = new Map();
  emit();
}

export const hasAgentPeeks = (sessionId: string): boolean => peeks.some((p) => p.sessionId === sessionId);

/** The chat hands its transcript over; kept only for a session with an open
 *  peek (a stray publish after the last close would otherwise leak). */
export function publishPeekTurns(
  sessionId: string,
  turns: readonly Turn[],
  tasks?: ReadonlyMap<string, TaskRecord>,
): void {
  if (!hasAgentPeeks(sessionId)) return;
  let changed = false;
  if (turnsBySession.get(sessionId) !== turns) {
    const next = new Map(turnsBySession);
    next.set(sessionId, turns);
    turnsBySession = next;
    changed = true;
  }
  if (tasks && tasksBySession.get(sessionId) !== tasks) {
    const next = new Map(tasksBySession);
    next.set(sessionId, tasks);
    tasksBySession = next;
    changed = true;
  }
  if (changed) emit();
}

export const getPeekTurns = (sessionId: string): readonly Turn[] | undefined => turnsBySession.get(sessionId);

/** The Agent tool segment with this id (a synthetic orphan parent included:
 *  it carries the id the same way), or null. */
export function findAgentSegment(turns: readonly Turn[] | undefined, toolUseId: string): ToolSegment | null {
  if (!turns || !toolUseId) return null;
  for (const t of turns) {
    if (t.role !== "assistant") continue;
    for (const s of t.segments as readonly Segment[]) {
      if (s.kind === "tool" && s.id === toolUseId) return s;
    }
  }
  return null;
}

export function useAgentSegment(sessionId: string, toolUseId: string): ToolSegment | null {
  const turns = useSyncExternalStore(
    subscribeAgentPeeks,
    () => turnsBySession.get(sessionId),
    () => turnsBySession.get(sessionId),
  );
  return findAgentSegment(turns, toolUseId);
}

/** Whether the subagent is still working, by the same rule as the inline agent
 *  card: the task registry's status when a record exists (a background Agent
 *  call's own tool segment finishes at once with a launch ack), else the
 *  segment's status. The peek is outside the chat's TasksContext, so the chat
 *  publishes its task index alongside the turns. */
export function useAgentRunning(sessionId: string, toolUseId: string): boolean {
  const turns = useSyncExternalStore(
    subscribeAgentPeeks,
    () => turnsBySession.get(sessionId),
    () => turnsBySession.get(sessionId),
  );
  const tasks = useSyncExternalStore(
    subscribeAgentPeeks,
    () => tasksBySession.get(sessionId),
    () => tasksBySession.get(sessionId),
  );
  const seg = findAgentSegment(turns, toolUseId);
  return seg ? agentCardModel(seg, taskFor(seg, tasks ?? null)).running : false;
}
