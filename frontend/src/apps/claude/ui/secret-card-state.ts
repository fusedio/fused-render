// The private secret card's state, React-free: what the row says happened, and
// whether a submit may go out. The value itself never enters this file's data:
// it is typed into the card's own field, handed to the controller once, and
// cleared before the request is awaited.
import type { PermissionRow } from "../protocol/types";

/** What the label is called when the agent sent none worth showing. */
export const SECRET_FALLBACK_LABEL = "a secret";

export type SecretOutcome = "open" | "saved" | "declined" | "timeout" | "cancelled";

/** The row's verdict. A save latches `secret_save`; everything else is a deny
 *  whose `reason` says whether the reader declined (none), ran out of time, or
 *  stopped the run, and an `expired` card is a run that ended unanswered. */
export function secretOutcome(row: Pick<PermissionRow, "decision" | "reason">): SecretOutcome {
  if (!row.decision) return "open";
  if (row.decision === "secret_save") return "saved";
  if (row.decision === "expired" || row.reason === "cancelled" || row.reason === "abandoned") return "cancelled";
  if (row.reason === "timeout") return "timeout";
  return "declined";
}

const SUFFIX: Record<Exclude<SecretOutcome, "open">, string> = {
  saved: "Saved privately",
  declined: "Declined",
  timeout: "Timed out",
  cancelled: "Cancelled",
};

/** The collapsed receipt row: "✓ <label> · Saved privately", "– <label> · Declined". */
export function secretReceipt(label: string, outcome: Exclude<SecretOutcome, "open">): string {
  return `${outcome === "saved" ? "✓" : "–"} ${label || SECRET_FALLBACK_LABEL} · ${SUFFIX[outcome]}`;
}

/** The label and reason the agent asked with, as plain strings. */
export function secretAsk(input: unknown): { label: string; reason: string } {
  const o = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  return { label: text(o.label), reason: text(o.reason) };
}

/** May this value be sent now? The value is kept as typed (a password may have
 *  spaces); only an empty one, or one while a send is in flight, is refused. */
export function canSubmitSecret(value: string, sending: boolean): boolean {
  return !sending && value.length > 0;
}
