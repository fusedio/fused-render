// The words on a wake rule: "9:57 am · Background task finished".
import { rowTime } from "./row-time";

const REASON: Record<string, string> = {
  task: "Background task finished",
  peer: "Message from another agent",
  wake: "Scheduled wake-up",
};

export function wakeLabel(b: { source?: string | undefined; ts?: number | undefined }, now: Date = new Date()): string {
  const reason = (b.source && REASON[b.source]) || "Later reply";
  const time = rowTime(b.ts, now);
  return time ? `${time} · ${reason}` : reason;
}
