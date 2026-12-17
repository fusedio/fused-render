// LEAVING THE PANEL'S CHAT WITH A ROUND ON OR NOTES UNSENT (SPEC §56 WS-55,
// WS-16) — the rule, apart from the modal that asks it (`LeaveChatModal`) and
// the chat that registers it (`ClaudeChat`), so it is tested without a DOM.
//
// In tabs mode the panel's chat marks the page on the left, and its notes and
// its round live in the chat's own state. The host's doors swap or close that
// chat — a ring on the rail, the rail's +, the panel's hide, a drag shut, a
// notification or Home link that opens another chat there — and every one of
// them asks the router's leave guard first (`confirmLeave`, through
// `WorkspaceHost.openRightView`). With no guard the notes vanished from view
// with no word (they are still in that chat's state: Back brings them back).
//
// The guard answers yes at once when nothing is held, a promise the reader
// answers when something is, and NO to a second door knocking while the
// question is up (the router's rule: that hop simply does not happen).

/** What leaving would hide: unsent notes, a round on (armed, recording or
 *  paused), and whether that round is a walkthrough recording. */
export interface LeaveHeld {
  notes: number;
  round: boolean;
  voice: boolean;
  /** Messages the server does not have yet (owner, 2026-12-17): parked in
   *  this page or still on their way. Leaving discards them. */
  unsent?: number;
}

/** Something to ask about, or null: nothing held, nothing asked. */
export function leaveHeld(notes: number, round: boolean, voice = false, unsent = 0): LeaveHeld | null {
  if (!(notes > 0 || round || unsent > 0)) return null;
  return { notes: Math.max(0, notes), round, voice: round && voice, ...(unsent > 0 ? { unsent } : {}) };
}

export interface LeaveQuestion {
  /** The leave guard's body (`registerLeaveGuard`): `held` is read live. */
  guard(held: LeaveHeld | null): boolean | Promise<boolean>;
  /** The reader's answer: true leaves, false stays. Closes the question. */
  answer(ok: boolean): void;
  /** A question is up. */
  open(): boolean;
}

/** `show` puts the question up (`held`) or takes it down (null). */
export function createLeaveQuestion(show: (held: LeaveHeld | null) => void): LeaveQuestion {
  let pending: ((ok: boolean) => void) | null = null;
  return {
    guard(held) {
      // A SECOND DOOR WHILE THE QUESTION IS UP is refused, not queued: the
      // reader is being asked about the first one.
      if (pending) return false;
      if (!held) return true;
      return new Promise<boolean>((resolve) => {
        pending = resolve;
        show(held);
      });
    },
    answer(ok) {
      const p = pending;
      pending = null;
      show(null);
      p?.(ok);
    },
    open: () => pending !== null,
  };
}
