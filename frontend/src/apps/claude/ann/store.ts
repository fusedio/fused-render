// THE NOTES THEMSELVES: the list, the param it survives in, and the four ways
// notes leave it (edited, removed, discarded, resolved after a clean send).
// T:6600-6620 (`annLoad`/`annSave`), 6580 (`annRoundStart`), 8401
// (`annNotesDiscard`), 10608 (`annResolveSent`).
//
// Plain TS with one injected `ParamsStore`, no React: `useAnnotations.ts`
// subscribes. That split is what lets the send path (which runs outside any
// render) stamp `label`/`sent` on the very list the chips are drawn from.
//
// `paneview` is NOT here even though it is one of the three params this
// subsystem reads. `pane/useNarrowView.ts` owns it already — the narrow view IS
// that param — and a second writer for one key is the bug D146 names in another
// costume. `mode.ts` consumes `narrowView.view` through a callback instead.
import type { ParamsStore } from "../params/store";
import { labelFor, resolveIn } from "./geometry";
import type { AnnPage, Annotation } from "./types";

/** T:6600 — the param's key. */
export const ANN_PARAM = "annotations";
/** T:7731 — "1" comment, "2" recording, anything else off. */
export const ANN_MODE_PARAM = "annmode";

/**
 * THE PAGE FIELDS A NOTE IS STAMPED WITH (SPEC §56 WS-53), from the page it was
 * made on: `{}` for none. The store's `add` stamps the page on screen; a note
 * card stamps its DRAFT when it opens, so a note finished after the page on
 * screen changed (a chip of another page pressed with the card open) keeps
 * the page its anchor is on (review, PR #2616). The host's `tab` is never
 * stamped.
 */
export function pageStamp(p: AnnPage | null | undefined): Partial<Annotation> {
  if (!p) return {};
  const out: Partial<Annotation> = { page: p.key };
  if (p.label) out.pageLabel = p.label;
  if (p.path) out.pagePath = p.path;
  if (p.url) out.pageUrl = p.url;
  out.pageKind = p.kind;
  if (p.mode) out.pageMode = p.mode;
  if (p.node) out.pageNode = p.node;
  return out;
}

/** T:6600 `annLoad`. Forgiving on purpose: the param is user-editable text in a
 *  URL, and a malformed one means "no notes", never a broken chat. */
export function parseAnnotations(raw: string | undefined | null): Annotation[] {
  try {
    const arr: unknown = JSON.parse(raw || "[]");
    if (!Array.isArray(arr)) return [];
    return arr.filter((c): c is Annotation => !!c && typeof c === "object");
  } catch {
    return [];
  }
}

/** T:6612 `annSave`'s payload — `JSON.stringify` of the list, verbatim, so a
 *  param written by the template reads here and the other way round. */
export function serializeAnnotations(list: readonly Annotation[]): string {
  return JSON.stringify(list);
}

/**
 * IS THIS NOTE SENDABLE — the one rule, in one place.
 *
 * A note carries WORDS (typed into the composer) or a STAMP (`t`, the second
 * into a walkthrough a wordless click marked, whose words the transcription
 * assigns later). Either one is a message; a note with neither is the empty
 * card a single click in Comment mode leaves behind, and nothing may send it.
 *
 * Three readers used to state that rule for themselves and the third disagreed:
 * `overviewForSend` filtered on `content || t`, the composer's Send affordance
 * matched it, and `mode.done()` looked only at `content` — so ✓ Done on a round
 * of stamped-but-wordless notes lit up the button, disarmed the mode, and left
 * the notes sitting there unsent (Bugbot, PR #1074). One predicate, three
 * callers, no drift.
 */
export function isSendable(note: Pick<Annotation, "content" | "t">): boolean {
  return !!note.content || typeof note.t === "number";
}

/**
 * THE SAME RULE, ASKED AT A MOMENT — and the moment is "are this note's words
 * still coming?" (Bugbot, PR #1074).
 *
 * A stamped mark is sendable BECAUSE the transcription fills it in, which is
 * exactly why it must not go out while that transcription is still on its way:
 * `beginSend` folds every pending sendable note into the message, so an Enter
 * pressed mid-walkthrough uploaded still-wordless marks and the transcript then
 * wrote words onto notes already stamped `sent` — words the agent never saw,
 * silently mutating a note it had already been handed. The nav lock does not
 * cover this: it greys the ways OUT of the chat, and the composer stays live on
 * purpose (a line typed during a walkthrough is a normal thing to send).
 *
 * So while the walkthrough owns the mode (`walkthroughOwns`: the mic's start
 * window, the recording itself, Stopping… and Transcribing…) a note with no
 * words is not sendable YET. A note that has words is sendable throughout —
 * including on the walkthrough's own auto-send, which fires from inside
 * Transcribing… the moment `assignWords` has written them. And once the mode is
 * off, a mark the transcription never filled in is sendable again exactly as
 * before: it is a spot the reader clicked, editable by hand and theirs to send.
 */
export function isSendableNow(
  note: Pick<Annotation, "content" | "t">,
  walkthroughLive: boolean,
): boolean {
  if (walkthroughLive && !note.content) return false;
  return isSendable(note);
}

/**
 * IS THERE A ROUND TO SEND — the whole question, in ONE place.
 *
 * Three readers used to spell it three ways: `mode.done()` asked
 * `isSendable(a) && !a.sent`, the composer's send gate asked the CHIP row
 * (`chipsOf` drops the sent ones) with `isSendableNow`, and the strip asked a
 * third. They agreed in the ordinary case and disagreed in exactly the one that
 * matters: ✓ Done read "there is something to send" off the STORE it had just
 * written to, while the gate that refuses the send read a React snapshot taken
 * before that write. The round was then disarmed with nothing sent (Akshil,
 * 2026-09-17).
 *
 * So both of them ask THIS, and a caller that can only see a list still gets the
 * same answer as one holding the store.
 */
export function hasSendable(
  list: readonly Pick<Annotation, "content" | "t" | "sent">[],
  walkthroughLive: boolean,
): boolean {
  return list.some((n) => !n.sent && isSendableNow(n, walkthroughLive));
}

export interface AnnStoreOptions {
  params: ParamsStore;
  /**
   * T:6606 had the HOSTED layout boot EMPTY, on the argument that a sidebar
   * teardown is a mode switch as often as a reload. That cost the reload case
   * every time (Akshil, 2026-09-11: "when I comment … and reload the page, the
   * comments should stay because they are in url — the comment mode stays but
   * the comments also should stay"), and the mode-switch case was never the
   * one people hit: leaving the pane clears nothing from the URL either way.
   * So both layouts now read the param at boot; `hosted` is kept for the
   * target machinery and no longer decides this.
   */
  hosted?: boolean;
  /** Injected in tests. */
  now?: () => number;
  /** `crypto.randomUUID` in the browser (T:7419); injected in tests so ids are
   *  assertable. */
  newId?: () => string;
  /**
   * THE PAGE ON SCREEN, for a chat that marks pages it does not own (the
   * workspace panel's, SPEC §56 WS-53). Every new note is stamped with it at
   * `add` — the ONE writer every note goes through (the comment commit, the
   * store's own marks, the recorder's marks, the XO point) — so no caller can
   * forget. Absent, or answering null: no stamp, today's notes.
   */
  page?: () => AnnPage | null;
}

export interface AnnStore {
  /** The list, as one stable array identity per change — `useSyncExternalStore`
   *  requires a snapshot that does not change while nothing has. */
  list(): readonly Annotation[];
  /** T:6608 `annPending` — the unsent ones, which are the send payload. */
  pending(): Annotation[];
  /** Fires after every write that changed something. */
  subscribe(cb: (list: readonly Annotation[]) => void): () => void;

  /** T:6580 `annRoundStart` — when the mode was last armed. The pin gate. */
  roundStart(): number;
  /** T:7631 — a fresh round over a clean app. Called by `mode.ts` on every arm,
   *  never by the UI. */
  startRound(at?: number): void;

  /** T:7419 `annCommit`'s new-note branch. Returns the note it saved. */
  add(note: Omit<Annotation, "id" | "createdAt"> & { id?: string; createdAt?: number }): Annotation;
  /** T:7424 — an EXISTING pending note's words. A sent note is Claude's already
   *  and is left alone. */
  edit(id: string, content: string): void;
  /** T:7009 (the chip's ✕) and T:7409 (the editor's Delete). */
  remove(id: string): void;
  /** T:8392 — a discarded recording's marks, all of them, in one write. */
  removeMany(ids: Iterable<string>): void;
  /** T:5867 step 1a of `enterNoPane`: the notes point at a document this target
   *  does not have. */
  clear(): void;
  /** The list, read again from the param — which now belongs to another chat
   *  this mount has moved to (`useAnnotations().reload`). Notifies, never
   *  writes. */
  reload(): void;

  /**
   * T:8401 `annNotesDiscard`'s list half — THIS round's unsent notes go, and
   * only this round's: an earlier round's are not this round's to throw, and a
   * sent one is already Claude's. Returns whether anything went.
   */
  discardRound(): boolean;
  /** T:10608 `annResolveSent` — a run that carried notes finished cleanly, so
   *  everything stamped `sent` is handled: drop it. */
  resolveSent(): boolean;
  /** T:16053 — the badge letters, stamped at SEND time off each note's index in
   *  the whole list (not in `pending`), so the letter on the overview is the
   *  letter on the chip. Mutates and saves; returns the stamped notes. */
  stampLabels(pending: readonly Annotation[]): Annotation[];
  /** T:16065 — the send took them. */
  markSent(pending: readonly Annotation[]): void;
  /** T:16086 — and the send did not land: give them back, re-APPENDING any that
   *  `resolveSent` has dropped in the meantime rather than flipping a flag on a
   *  snapshot nothing holds. */
  unmarkSent(pending: readonly Annotation[]): void;

  /** T:10256 `annApplyOverview`'s write half: replace the notes whose ids these
   *  carry, keeping list order. One save, one notification, whatever the count —
   *  the overview folds into a whole message, not note by note. */
  merge(notes: readonly Annotation[]): void;

  /** T:6680 `annResolve` — the note's element in a document, or null. */
  resolve(c: Annotation, doc: Document | null): Element | null;

  /** T:7761 `annModeWant`/`annModeSync`: "1" armed, "2" recording, "0" off — and
   *  the write is SKIPPED when the URL already MEANS this, because a semantic
   *  no-op still costs a history entry (T:7639, RH/PR). */
  syncModeParam(want: "0" | "1" | "2"): void;
  /** T:7743 `annBootMode`'s reading. */
  modeParam(): string | undefined;
}

export function createAnnStore(opts: AnnStoreOptions): AnnStore {
  const { params } = opts;
  const now = opts.now ?? (() => Date.now());
  const newId =
    opts.newId ??
    (() =>
      typeof crypto !== "undefined" && crypto.randomUUID
        ? crypto.randomUUID()
        : "ann-" + now().toString(36) + "-" + Math.random().toString(36).slice(2, 8));

  let list: Annotation[] = parseAnnotations(params.get(ANN_PARAM));
  let round = 0;
  const subs = new Set<(list: readonly Annotation[]) => void>();

  // ONE write path, so there is no way to change the list without the param and
  // the subscribers hearing about it — T's `annSave` is `params.set` plus
  // `renderAnn`, and every mutation in T goes through it.
  const save = () => {
    params.set({ [ANN_PARAM]: serializeAnnotations(list) });
    for (const cb of subs) cb(list);
  };
  // A replacement, not an in-place splice: the snapshot identity has to change
  // exactly when the content does.
  const replace = (next: Annotation[]) => {
    list = next;
    save();
  };

  return {
    list: () => list,
    pending: () => list.filter((c) => !c.sent),
    subscribe(cb) {
      subs.add(cb);
      return () => {
        subs.delete(cb);
      };
    },

    roundStart: () => round,
    startRound(at) {
      round = at ?? now();
    },

    add(note) {
      const saved: Annotation = {
        ...(note as Annotation),
        id: note.id ?? newId(),
        createdAt: note.createdAt ?? now(),
      };
      // A note that already names its page keeps it (a re-add, a test, and a
      // card's draft, stamped when the card opened — `pageStamp`).
      if (saved.page === undefined && opts.page) {
        let p: AnnPage | null = null;
        try {
          p = opts.page();
        } catch {
          p = null; // a host lookup that threw is "no page", never a lost note
        }
        Object.assign(saved, pageStamp(p));
      }
      replace(list.concat([saved]));
      return saved;
    },
    edit(id, content) {
      const c = list.find((a) => a.id === id);
      if (!c || c.sent) return;
      replace(list.map((a) => (a.id === id ? { ...a, content } : a)));
    },
    remove(id) {
      const next = list.filter((a) => a.id !== id);
      if (next.length !== list.length) replace(next);
    },
    removeMany(ids) {
      const drop = new Set(ids);
      if (!drop.size) return;
      const next = list.filter((a) => !drop.has(a.id));
      if (next.length !== list.length) replace(next);
    },
    clear() {
      // THE PARAM IS LEFT ALONE (T:5767, `enterNoPane` step 1a): this drops the
      // LIST, it does not rewrite the URL. A folder that still carries an old
      // bookmark's `annotations` keeps it — the same forgiving posture the
      // stale `annmode`, `paneview` and `split` get there, and the reason the
      // bookmark still round-trips the day that folder becomes an app and gets
      // its pane back. So this is the one write that notifies WITHOUT saving.
      if (!list.length) return;
      list = [];
      for (const cb of subs) cb(list);
    },
    reload() {
      const next = parseAnnotations(params.get(ANN_PARAM));
      if (!next.length && !list.length) return;
      list = next;
      for (const cb of subs) cb(list);
    },

    discardRound() {
      const keep = list.filter((a) => a.sent || (a.createdAt || 0) < round);
      if (keep.length === list.length) return false;
      replace(keep);
      return true;
    },
    resolveSent() {
      if (!list.some((c) => c.sent)) return false;
      replace(list.filter((c) => !c.sent));
      return true;
    },
    stampLabels(pending) {
      const stamped: Annotation[] = [];
      const next = list.slice();
      pending.forEach((p) => {
        const i = next.findIndex((a) => a.id === p.id);
        if (i === -1) return;
        const c = { ...next[i], label: labelFor(i) };
        next[i] = c;
        stamped.push(c);
      });
      if (stamped.length) replace(next);
      return stamped;
    },
    markSent(pending) {
      const ids = new Set(pending.map((p) => p.id));
      if (!ids.size) return;
      replace(list.map((a) => (ids.has(a.id) ? { ...a, sent: 1 as const } : a)));
    },
    unmarkSent(pending) {
      if (!pending.length) return;
      const byId = new Map(list.map((a) => [a.id, a]));
      const next = list.map((a) =>
        byId.has(a.id) && pending.some((p) => p.id === a.id) ? { ...a, sent: 0 as const } : a,
      );
      for (const p of pending) {
        if (!byId.has(p.id)) next.push({ ...p, sent: 0 });
      }
      replace(next);
    },

    merge(notes) {
      if (!notes.length) return;
      const by = new Map(notes.map((n) => [n.id, n]));
      let touched = false;
      const next = list.map((a) => {
        const n = by.get(a.id);
        if (!n || n === a) return a;
        touched = true;
        return n;
      });
      if (touched) replace(next);
    },

    resolve: (c, doc) => resolveIn(c, doc),

    syncModeParam(want) {
      const cur = params.get(ANN_MODE_PARAM);
      const curOn = cur === "1" || cur === "2";
      const wantOn = want === "1" || want === "2";
      if (curOn !== wantOn || (wantOn && cur !== want)) {
        params.set({ [ANN_MODE_PARAM]: want });
      }
    },
    modeParam: () => params.get(ANN_MODE_PARAM),
  };
}
