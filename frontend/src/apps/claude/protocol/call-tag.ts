// A MESSAGE A CALL SENT (SPEC §58 BT-34/BT-35, D1791, D1792): answers on calls
// and meeting notes start their turns with this tag (`browser_call_chat.TAG`),
// so the chat's user bubble wears a small "From the call" tag instead of the
// raw words, and the history reads right. The model reads the tag as words.

export const CALL_TAG = "[From the call]";

/** The message without its tag when a call sent it, else null. */
export function fromTheCall(text: string | null | undefined): string | null {
  if (typeof text !== "string") return null;
  const t = text.trimStart();
  if (!t.startsWith(CALL_TAG)) return null;
  return t.slice(CALL_TAG.length).trimStart();
}
