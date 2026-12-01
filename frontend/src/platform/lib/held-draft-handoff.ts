// THE RAIL'S NEW TASK CARD → THE CLAUDE SIDEBAR (Akshil, 2026-11-29: "have a
// open button which opens it in sidebar"). The card's Open hops to the folder's
// sidebar landing; that landing holds ONE task draft in its box (ClaudeChat
// `held`) and only picks the folder's newest on its first listing — a sidebar
// already standing on that landing has picked, so the card's words would land
// in its Recent list instead of its box. So the card leaves a ONE-SHOT request
// naming the draft and the folder, and the landing composer for that folder
// takes it, exactly as a press on that draft's row there would (`onFillDraft`).
// Short-lived: a request nobody takes must not fill some later landing. And a
// taken one stays takeable for a beat (`REMOUNT_MS`): the hop can remount the
// sidebar's chat, and the instance that took it first is then gone.
import type { TaskDraftForm } from "./drafts";

const TTL_MS = 10_000;
const REMOUNT_MS = 2_000;

export interface HeldDraftHandoff {
  /** The landing's folder (the card's target). */
  file: string;
  /** `draft:<id>` — the record the card wrote. */
  key: string;
  form: TaskDraftForm | null;
  /** The record's version once the card's write landed (`handoff()`), so the
   *  landing can tell a listing that has not caught up from a newer row. */
  version?: number;
}

let pending: (HeldDraftHandoff & { at: number; takenAt?: number }) | null = null;
const listeners = new Set<() => void>();

const trim = (p: string) => p.replace(/\/+$/, "");

export function handHeldDraft(h: HeldDraftHandoff): void {
  pending = { ...h, at: Date.now() };
  listeners.forEach((fn) => fn());
}

/** The request for `file`; spent `REMOUNT_MS` after its first taking. */
export function takeHeldDraft(file: string | null | undefined): HeldDraftHandoff | null {
  if (!pending) return null;
  const now = Date.now();
  if (now - pending.at > TTL_MS || (pending.takenAt && now - pending.takenAt > REMOUNT_MS)) {
    pending = null;
    return null;
  }
  if (!file || trim(pending.file) !== trim(file)) return null;
  pending.takenAt ??= now;
  return {
    file: pending.file,
    key: pending.key,
    form: pending.form,
    ...(pending.version !== undefined ? { version: pending.version } : {}),
  };
}

/**
 * THE TAKER IS DONE WITH `key` — sent or scheduled it, or moved its box to
 * another draft — so the request is spent now, not at the end of the remount
 * window: a second landing on the same folder must not re-take a draft that
 * has already gone. A request naming another key is left alone.
 */
export function spendHeldDraft(key: string | null | undefined): void {
  if (pending && key && pending.key === key && pending.takenAt) pending = null;
}

export function subscribeHeldDraft(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
