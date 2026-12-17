// The private secret ask (agent.SECRET_TOOL, `request_secret`): the agent needs a
// value, a sudo password most often, and asks here instead of in the chat.
//
//   * Save securely sends the value once. The server writes it to a private file
//     and the agent is handed the file's path; the value is on no row, no
//     transcript and no log, and this card clears its field before the request
//     is awaited, so nothing of it outlives the click but the request itself.
//   * Decline tells the agent no, and to not ask again in chat.
//   * Answered, the card collapses to one muted receipt line.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Eye, EyeOff, KeyRound, Lock } from "lucide-react";

import { Input } from "@platform/shadcn/ui/input";
import { cn } from "@platform/lib/utils";

import type { ChatController } from "../protocol/controller-api";
import type { PermissionRow } from "../protocol/types";
import { useAgent } from "./agent-context";
import { canSubmitSecret, mayTakeFocus, reasonParts, secretAsk, secretOutcome, secretReceipt } from "./secret-card-state";
import "./secret-card.css";

const PRIVACY_CHIP = "Private · deleted after use";
const PRIVACY_TIP =
  "Kept out of chat. Saved to a private file only this agent's commands can read; deleted when the run ends or after 15 minutes.";

export interface SecretCardProps {
  row: PermissionRow;
  onAnswer: ChatController["answerSecret"];
}

export function SecretCard({ row, onAnswer }: SecretCardProps) {
  const agent = useAgent();
  const outcome = secretOutcome(row);
  const { label, reason } = secretAsk(row.input);
  const [value, setValue] = useState("");
  const [shown, setShown] = useState(false);
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState("");
  // The shared Input does not forward a ref (React 18), so the field is found
  // through its wrapper.
  const wrap = useRef<HTMLDivElement>(null);
  const field = () => wrap.current?.querySelector("input") ?? null;
  const caret = useRef<[number, number] | null>(null);
  // The double-submit guard is a ref: two Enters in one frame both see the
  // state from before either's re-render.
  const inFlight = useRef(false);

  // Focus the field as the card appears, unless the reader is typing somewhere
  // else (the composer, another field): their keystrokes stay where they are.
  useEffect(() => {
    const active = typeof document === "undefined" ? null : document.activeElement;
    const body = typeof document === "undefined" ? null : document.body;
    const stack = wrap.current?.closest?.(".chat-tailpin") ?? null;
    if (mayTakeFocus(active, body, stack)) field()?.focus();
  }, []);

  // Showing or hiding swaps the field's type, which can move the caret to the
  // end; put it back where it was.
  useLayoutEffect(() => {
    const at = caret.current;
    const el = field();
    caret.current = null;
    if (!at || !el) return;
    el.focus();
    el.setSelectionRange(at[0], at[1]);
  }, [shown]);

  const sendError = row.sendError || failure;

  async function send(answer: string | null) {
    if (inFlight.current) return;
    if (answer !== null && !canSubmitSecret(answer, false)) return;
    inFlight.current = true;
    setSending(true);
    setFailure("");
    // Cleared before the await: a stale value must not sit in state while the
    // request is out, and a re-render cannot show it.
    setValue("");
    let landed = false;
    try {
      landed = await onAnswer(row.id, answer);
    } catch (err) {
      setFailure("Could not send that: " + (err instanceof Error ? err.message : String(err)));
    }
    inFlight.current = false;
    setSending(false);
    // A failed save gives the reader their text back; a decline has none to give.
    if (!landed && answer !== null) setValue((cur) => cur || answer);
  }

  if (outcome !== "open") {
    return (
      <div
        className={cn("turn", "perm", "resolved", "secret-card", "is-receipt")}
        data-perm-id={row.id}
        data-secret-outcome={outcome}
      >
        {secretReceipt(label, outcome)}
      </div>
    );
  }

  const what = label || "a secret";
  return (
    <form
      className={cn("turn", "perm", "gate-card", "secret-card")}
      data-perm-id={row.id}
      onSubmit={(e) => {
        e.preventDefault();
        void send(value);
      }}
    >
      <div className="gate-head secret-head">
        <KeyRound className="secret-icon" size={15} aria-hidden="true" />
        <span className="secret-label">
          {agent.label} needs <span className="gate-tool">{what}</span>
        </span>
      </div>
      {reason ? (
        <div className="gate-sub secret-reason">
          {reasonParts(reason).map((part, i) => (part.code ? <code key={i}>{part.text}</code> : part.text))}
        </div>
      ) : null}
      <div className="secret-field" ref={wrap}>
        <Input
          type={shown ? "text" : "password"}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          aria-label={what}
          placeholder={what}
          className="secret-input"
          autoComplete="off"
          spellCheck={false}
          data-1p-ignore
          data-lpignore="true"
          data-bwignore
          disabled={sending}
        />
        <button
          type="button"
          className="secret-eye"
          aria-label={shown ? "Hide value" : "Show value"}
          aria-pressed={shown}
          // Keep focus (and the caret) in the field when the toggle is pressed.
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            const el = field();
            caret.current = el ? [el.selectionStart ?? value.length, el.selectionEnd ?? value.length] : null;
            setShown((s) => !s);
          }}
        >
          {shown ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
        </button>
      </div>
      <div className="gate-actions">
        <button type="submit" className="gate-btn is-primary" disabled={!canSubmitSecret(value, sending)}>
          Save securely
        </button>
        <button type="button" className="gate-btn" disabled={sending} onClick={() => void send(null)}>
          Decline
        </button>
        <span className="secret-privacy" title={PRIVACY_TIP}>
          <Lock size={11} aria-hidden="true" />
          {PRIVACY_CHIP}
        </span>
      </div>
      {sending ? <div className="gate-status">sending…</div> : null}
      {sendError && !sending ? (
        <div className="gate-status deny" role="alert">
          {sendError}
        </div>
      ) : null}
    </form>
  );
}

export default SecretCard;
