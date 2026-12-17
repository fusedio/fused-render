// LEAVING THE PANEL'S CHAT WITH NOTES UNSENT OR A ROUND ON (SPEC §56 WS-55;
// the rule is `ui/leave-ask`). A window-level modal portaled into the chat's
// document — the host's — so its scrim covers the tabs too. Escape and the scrim STAY: a
// stray key must never leave, and never send.
import { useRef } from "react";
import { Modal } from "@platform/ui/modal/Modal";
import type { LeaveHeld } from "./leave-ask";

/** The question's words — pure, so they are tested without a DOM. */
export function leaveChatCopy(held: LeaveHeld): { title: string; body: string; leave: string; done: string | null; stay: string } {
  const u = held.unsent ?? 0;
  if (u > 0) {
    // NOT ON THE SERVER YET (owner, 2026-12-17: "show a warning that this msg
    // is not sent to server — wait or discard"). Wait stays, and the line
    // goes out on its own; Discard leaves without it. Notes, if any, stay
    // with this chat as always.
    const one = u === 1;
    const n = held.notes;
    return {
      title: one ? "Message not sent yet" : `${u} messages not sent yet`,
      body:
        // No promise that Wait sends: a "not sent" row waits for the reader's
        // own resend (Bugbot).
        `${one ? "It hasn't" : "They haven't"} reached the server yet. If you leave now, ${one ? "it is" : "they are"} discarded.` +
        (n > 0 ? ` Your ${n === 1 ? "unsent note stays" : `${n} unsent notes stay`} with this chat.` : ""),
      leave: "Discard",
      done: null,
      stay: "Wait",
    };
  }
  const n = held.notes;
  const notes = n === 1 ? "1 unsent note" : `${n} unsent notes`;
  // Nothing made yet, the way out only ends the mode — but a walkthrough's
  // words are its notes, so it always sends.
  const sends = n > 0 || held.voice;
  return {
    title: n > 0 ? "This chat has unsent notes" : held.voice ? "Voice annotation is still on" : "Commenting is still on",
    body:
      n > 0
        ? `This chat has ${notes}. If you leave, ${n === 1 ? "it stays" : "they stay"} with this chat until you come back and send ${n === 1 ? "it" : "them"}.`
        : held.voice
          ? "Leaving this chat stops the recording and keeps it — nothing is sent."
          : "Leaving this chat stops commenting on your tabs.",
    leave: "Leave",
    done: sends ? "Done — send notes" : "Stop commenting",
    stay: "Stay",
  };
}

export function LeaveChatModal({
  held,
  onLeave,
  onDone,
  onStay,
}: {
  held: LeaveHeld;
  /** Go: the notes stay in this chat's state; a live walkthrough is stopped
   *  and kept by the chat's own teardown, never transcribed or sent. */
  onLeave: () => void;
  /** Finish as the bar's ✓ Done / ■ would, and stay on this chat. */
  onDone: () => void;
  /** Stay — also Escape and the scrim. */
  onStay: () => void;
}) {
  const stayRef = useRef<HTMLButtonElement>(null);
  const copy = leaveChatCopy(held);
  return (
    <Modal
      title={copy.title}
      onClose={onStay}
      initialFocus={stayRef}
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onLeave}>
            {copy.leave}
          </button>
          {copy.done ? (
            <button type="button" className="btn btn-secondary" onClick={onDone}>
              {copy.done}
            </button>
          ) : null}
          <button ref={stayRef} type="button" className="btn btn-primary" onClick={onStay}>
            {copy.stay}
          </button>
        </>
      }
    >
      <p>{copy.body}</p>
    </Modal>
  );
}

export default LeaveChatModal;
