// A question card's half-made answer: THE ONE COPY of it, shared by the card
// and the chat's composer (D1583, after T3 Code's pending-user-input store).
//
// The card's picks, typed "Other" text, skips and open tab lived only in its
// own React state, so walking to another task and back — which unmounts the
// chat — threw them away and the reader had to answer every question again
// (Akshil, 2026-11-26). This map, keyed by the request's id, survives that —
// and since D1583 it IS the card's state, not a copy of it: the composer
// below the card edits the active question's typed answer here, the card
// repaints from here, and both surfaces of one chat (pane and rail card) read
// the same record. React reads it through `useQuestionDraft`.
import { useCallback, useMemo, useSyncExternalStore } from "react";

export interface QuestionDraft {
  /** How many questions the draft was made for — a row whose question list
   *  changed length is a different card, and its draft does not apply. */
  n: number;
  picked: string[][];
  otherOpen: boolean[];
  otherText: string[];
  skipped: boolean[];
  active: number;
}

/** Newest kept; an unanswered card that expired never clears its own entry. */
const MAX_DRAFTS = 40;

/** In memory on purpose: per D1386 (tests/test_browser_storage_allowlist.py)
 *  anything the reader would miss across a relaunch belongs behind an API, not
 *  in browser storage. The ask is "leave the task and come back", which never
 *  leaves this document, so a module map covers it. */
const drafts = new Map<string, QuestionDraft>();
const listeners = new Set<() => void>();
function emit(): void {
  for (const fn of Array.from(listeners)) fn();
}
function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** Nothing chosen, typed, skipped or moved to — not worth keeping. */
function isEmpty(d: QuestionDraft): boolean {
  return (
    d.active === 0 &&
    d.picked.every((p) => !p.length) &&
    d.otherOpen.every((o) => !o) &&
    d.otherText.every((t) => !t) &&
    d.skipped.every((s) => !s)
  );
}

/** The saved draft for request `id`, or null when there is none for a card of
 *  `n` questions. */
export function readQuestionDraft(id: string, n: number): QuestionDraft | null {
  if (!id) return null;
  const d = drafts.get(id);
  if (!d || d.n !== n) return null;
  return { ...d, active: Math.min(Math.max(0, d.active), n - 1) };
}

export function writeQuestionDraft(id: string, draft: QuestionDraft): void {
  if (!id) return;
  // Delete first so a write moves the entry to the newest end of the map.
  drafts.delete(id);
  if (!isEmpty(draft)) drafts.set(id, draft);
  while (drafts.size > MAX_DRAFTS) {
    const oldest = drafts.keys().next().value;
    if (oldest === undefined) break;
    drafts.delete(oldest);
  }
  emit();
}

export function clearQuestionDraft(id: string): void {
  if (drafts.delete(id)) emit();
}

/** A card of `n` questions nobody has touched. */
export function blankQuestionDraft(n: number): QuestionDraft {
  return {
    n,
    picked: Array.from({ length: n }, () => []),
    otherOpen: Array.from({ length: n }, () => false),
    otherText: Array.from({ length: n }, () => ""),
    skipped: Array.from({ length: n }, () => false),
    active: 0,
  };
}

/** Change request `id`'s draft (a blank one when there is none), in one write. */
export function updateQuestionDraft(id: string, n: number, fn: (d: QuestionDraft) => QuestionDraft): void {
  if (!id) return;
  writeQuestionDraft(id, fn(readQuestionDraft(id, n) ?? blankQuestionDraft(n)));
}

/**
 * Request `id`'s draft for a card of `n` questions, live: every write — the
 * card's own clicks, the composer's keystrokes — repaints every reader. The
 * setter takes an updater, applied to the CURRENT record at the moment of the
 * write (two writes in one tick both land).
 */
export function useQuestionDraft(
  id: string,
  n: number,
): [QuestionDraft, (fn: (d: QuestionDraft) => QuestionDraft) => void] {
  // The raw record, not `readQuestionDraft`'s clamped copy: a snapshot has to
  // be the same object until it changes, or React re-renders forever.
  const raw = useSyncExternalStore(subscribe, () => drafts.get(id), () => drafts.get(id));
  const draft = useMemo(() => {
    if (!raw || raw.n !== n) return blankQuestionDraft(n);
    return raw.active >= 0 && raw.active < n ? raw : { ...raw, active: Math.min(Math.max(0, raw.active), n - 1) };
  }, [raw, n]);
  const update = useCallback((fn: (d: QuestionDraft) => QuestionDraft) => updateQuestionDraft(id, n, fn), [id, n]);
  return [draft, update];
}

/* ── THE CARD'S PRIMARY ACTION, REACHABLE FROM THE COMPOSER ─────────────────
   Enter in the composer while a question is open does what T3 Code's does —
   `onAdvanceActivePendingUserInput`: the next question, or the whole card sent
   from the last one — which on this card is its own primary button (Next /
   Send answer). The card registers that button's handler here, and whether it
   is mid-post (T3 locks the composer while the answer is "Submitting…"), so the
   key and the button can never mean two different things. Several mounts of
   one chat register the same request; the newest answers. */
const advancers = new Map<string, Array<() => void>>();
const busy = new Set<string>();

export function registerQuestionAdvance(id: string, fn: () => void): () => void {
  const list = advancers.get(id) ?? [];
  list.push(fn);
  advancers.set(id, list);
  return () => {
    const now = (advancers.get(id) ?? []).filter((f) => f !== fn);
    if (now.length) advancers.set(id, now);
    else advancers.delete(id);
  };
}

/** Press question `id`'s primary action. False when no card of it is mounted. */
export function advanceQuestion(id: string): boolean {
  const list = advancers.get(id);
  const fn = list?.[list.length - 1];
  if (!fn) return false;
  fn();
  return true;
}

export function setQuestionBusy(id: string, on: boolean): void {
  if (!id || busy.has(id) === on) return;
  if (on) busy.add(id);
  else busy.delete(id);
  emit();
}

/** Is question `id`'s answer on its way (the card said "sending…")? */
export function useQuestionBusy(id: string): boolean {
  return useSyncExternalStore(subscribe, () => busy.has(id), () => busy.has(id));
}

/** Test seam: the map is module-level and bun shares one process per run. */
export function resetQuestionDraftsForTests(): void {
  drafts.clear();
  advancers.clear();
  busy.clear();
  emit();
}
