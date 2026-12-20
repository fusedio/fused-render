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
export function secretOutcome(row: Pick<PermissionRow, "decision" | "reason" | "held" | "queuedAhead">): SecretOutcome {
  // A decline the queue is holding is answered all the same: reading it as open
  // would hand a reloaded card its field back.
  if (!row.decision) return row.held === true ? "declined" : "open";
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

/** The verdict a settled `request_secret` call's output states, for a row drawn
 *  from the transcript alone. The output is the agent's own reply sentence; only
 *  its opening says which way the ask went. A call that errored, was
 *  interrupted or has no output was not answered: it reads as cancelled. */
export function secretOutcomeOfOutput(
  output: string | null | undefined,
  status?: string,
): Exclude<SecretOutcome, "open"> {
  const text = status === "error" ? "" : (output ?? "");
  if (text.startsWith("Saved to ")) return "saved";
  if (text.startsWith("No answer in time")) return "timeout";
  if (text.startsWith("The user declined")) return "declined";
  return "cancelled";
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

/** The ask's reason as spans: `code` for what sits between a pair of backticks,
 *  plain text for the rest. Nothing else is interpreted. */
export function reasonParts(reason: string): Array<{ code: boolean; text: string }> {
  const out: Array<{ code: boolean; text: string }> = [];
  let at = 0;
  for (const m of reason.matchAll(/`([^`]+)`/g)) {
    if (m.index > at) out.push({ code: false, text: reason.slice(at, m.index) });
    out.push({ code: true, text: m[1] ?? "" });
    at = m.index + m[0].length;
  }
  if (at < reason.length) out.push({ code: false, text: reason.slice(at) });
  return out;
}

/** May the card take focus as it appears? Only when nothing else holds it, or
 *  focus is on a non-editable control inside the chat's card stack (a
 *  button): a reader typing in the composer or any field, another card's
 *  included, must not have their keystrokes moved into the password box. */
export function mayTakeFocus(
  active: unknown,
  body: unknown,
  cardStack: { contains(node: never): boolean } | null,
): boolean {
  if (!active || active === body) return true;
  const el = active as { tagName?: string; isContentEditable?: boolean };
  const tag = String(el.tagName ?? "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || el.isContentEditable) return false;
  return !!cardStack?.contains(active as never);
}
