// A SUGGESTION PILL'S PROMPT FOR A CHAT THAT IS NOT ON SCREEN YET (D1767):
// a pill pressed on a browser tab's page opens the panel on the chat bound to
// that tab, and the prompt goes as that chat's next message once its mount is
// on screen and its history has loaded. One staged prompt at a time, for one
// session, spent by the first mount that takes it, and gone after a while
// (a chat that never came must not send it later out of the blue).

export const PILL_RUN_EVENT = "fused:pill-run";
/** How long a staged prompt waits for its chat. */
export const PILL_RUN_TTL_MS = 20_000;

let staged: { session: string; prompt: string; at: number } | null = null;

/** Stage `prompt` for session `session` and tell the mounted chats. */
export function stagePillFollowUp(session: string, prompt: string, now = Date.now()): void {
  staged = { session, prompt, at: now };
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PILL_RUN_EVENT));
}

/** The prompt staged for `session`, taken (null: none, another's, or stale). */
export function takePillFollowUp(session: string | null | undefined, now = Date.now()): string | null {
  if (!staged || !session) return null;
  if (now - staged.at > PILL_RUN_TTL_MS) {
    staged = null;
    return null;
  }
  if (staged.session !== session) return null;
  const prompt = staged.prompt;
  staged = null;
  return prompt;
}

/** Test-only. */
export function resetPillRunForTests(): void {
  staged = null;
}
