// SWITCHING TABS IN THE MIDDLE OF A ROUND (SPEC §56 WS-53; owner, 2026-12-02:
// "commenting is in progress and you are switching tabs — do you wish to
// comment on multiple tabs? If no, we stop and are done with comments: we give
// it DONE. If yes, we continue. On Settings or the file explorer — Fused
// Render system pages — we show a warning that you cannot use this for
// commenting").
//
// The workspace panel's chat asks it ONCE per round, the first time the page
// on screen changes while comment mode is armed or a walkthrough records
// (`ui/switch-ask`, the rule). Window-level: the shell's own modal chassis,
// portaled into the chat's document — the host's — so its scrim covers the
// tabs' frames too, focus is held in it and Escape works. Escape and a press
// on the scrim are the primary, "keep going": a stray key must never send.
import { useRef } from "react";
import { Modal } from "@platform/ui/modal/Modal";
import type { SwitchAsk } from "./switch-ask";

export type { SwitchAsk };

/** The question's words — pure, so they are tested without a DOM. */
export function switchRoundCopy(ask: SwitchAsk, hasNotes: boolean): {
  title: string;
  body: string;
  done: string;
  keep: string;
} {
  const title = ask.voice ? "Voice annotation is still on" : "Commenting is still on";
  // Nothing made yet: there is nothing to send, so the way out only ends the
  // mode. A walkthrough's words are its notes, so it always sends.
  const done = ask.voice || hasNotes ? "Done — send notes" : "Stop commenting";
  // …and the question's last words say the same thing the button does.
  const out = ask.voice || hasNotes ? "finish and send your notes" : "stop commenting";
  if (ask.system) {
    return {
      title,
      body: ask.voice
        ? `You switched to ${ask.label}, which can't be annotated. The recording keeps running — keep annotating on your other tabs, or ${out}?`
        : `You switched to ${ask.label}, which can't be commented on. Keep commenting on your other tabs, or ${out}?`,
      done,
      keep: ask.voice ? "Keep annotating" : "Keep commenting",
    };
  }
  return {
    title,
    body: ask.voice
      ? `You switched to ${ask.label}. Annotate this tab too, or ${out}?`
      : `You switched to ${ask.label}. Comment on this tab too, or ${out}?`,
    done,
    keep: ask.voice ? "Annotate this tab too" : "Comment on this tab too",
  };
}

export function SwitchRoundModal({
  ask,
  hasNotes,
  onKeep,
  onDone,
}: {
  ask: SwitchAsk;
  /** Unsent notes exist (any page): "Done" sends them. */
  hasNotes: boolean;
  /** Keep going — also Escape and the scrim. */
  onKeep: () => void;
  /** Finish the round as the bar's ✓ Done / ■ would. */
  onDone: () => void;
}) {
  const keepRef = useRef<HTMLButtonElement>(null);
  const copy = switchRoundCopy(ask, hasNotes);
  return (
    <Modal
      title={copy.title}
      onClose={onKeep}
      initialFocus={keepRef}
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onDone}>
            {copy.done}
          </button>
          <button ref={keepRef} type="button" className="btn btn-primary" onClick={onKeep}>
            {copy.keep}
          </button>
        </>
      }
    >
      <p>{copy.body}</p>
    </Modal>
  );
}

export default SwitchRoundModal;
