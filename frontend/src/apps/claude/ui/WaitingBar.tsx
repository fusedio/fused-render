// THE WAITING BAR: while a blocking card (question, approval, plan) is open AND
// scrolled out of view, one slim line above the composer says what the run is
// waiting for and offers a jump back to it. The card itself is an ordinary
// block at the end of the log.
//
// It never stands in for the composer (D1583, Akshil 2026-12-04): the composer
// and its Stop stay put while a card is open, and a line typed there answers or
// declines the card (`composerCard.ts`).
import type { PermissionRow } from "../protocol/types";
import { ANSWERABLE_TOOL, PLAN_TOOL, SECRET_TOOL } from "../protocol/summaries";
import { SECRET_FALLBACK_LABEL, secretAsk } from "./secret-card-state";

export type WaitingKind = "question" | "permission" | "plan" | "secret";

/** The rows a card is open for: the one rule the card and the bar share. */
export function openCardRows(rows: PermissionRow[]): PermissionRow[] {
  return rows.filter((p) => p && p.id && !p.decision);
}

/** The kind of the NEWEST open row, or null when no card is open. */
export function waitingKind(rows: PermissionRow[]): WaitingKind | null {
  const open = openCardRows(rows);
  const last = open[open.length - 1];
  if (!last) return null;
  return last.tool === ANSWERABLE_TOOL
    ? "question"
    : last.tool === PLAN_TOOL
      ? "plan"
      : last.tool === SECRET_TOOL
        ? "secret"
        : "permission";
}

/** What the newest open card asks for when it is a secret ask ("sudo password"),
 *  else "": the words a waiting line puts after "Waiting for your". */
export function waitingSecretLabel(rows: PermissionRow[]): string {
  const open = openCardRows(rows);
  const last = open[open.length - 1];
  if (!last || last.tool !== SECRET_TOOL) return "";
  return secretAsk(last.input).label || SECRET_FALLBACK_LABEL;
}

export function waitingText(kind: WaitingKind, agentName: string, what = ""): string {
  return kind === "question"
    ? `${agentName} is waiting for your answer`
    : kind === "plan"
      ? "Waiting for you to review the plan"
      : kind === "secret"
        ? `Waiting for your ${what || SECRET_FALLBACK_LABEL}`
        : "Waiting for your approval";
}

export function jumpLabel(kind: WaitingKind): string {
  return kind === "question"
    ? "Jump to question"
    : kind === "plan"
      ? "Jump to plan"
      : kind === "secret"
        ? "Jump to request"
        : "Jump to approval";
}

export interface WaitingBarProps {
  kind: WaitingKind;
  agentName: string;
  /** For a secret ask: what it asks for. */
  what?: string;
  showJump: boolean;
  onJump: () => void;
}

export function WaitingBar({ kind, agentName, what, showJump, onJump }: WaitingBarProps) {
  return (
    <div className="waiting-bar" role="status">
      <span className="waiting-bar-dot" aria-hidden="true" />
      <span className="waiting-bar-text">{waitingText(kind, agentName, what)}</span>
      {showJump ? (
        <button type="button" className="waiting-bar-jump" onClick={onJump}>
          {jumpLabel(kind)}
        </button>
      ) : null}
    </div>
  );
}

export default WaitingBar;
