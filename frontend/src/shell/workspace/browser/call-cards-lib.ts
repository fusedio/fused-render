// THE QUESTION CARD OVER A BROWSER TAB'S PAGE, THE PURE PART (SPEC §58 BT-34,
// D1791, D1793): where the card sits. What it shows is the panel's own block
// (`CallQuestions`: one question on view, paged), so the two never differ; it
// never folds or fades away on a timer — a question stays until dismissed,
// added to the chat, or the call ends.

export const CARD_W = 320;

/** The card's anchor from the slot's rect: its top-right corner. */
export function cardsAnchor(slot: { left: number; top: number; width: number; height: number }, viewportWidth: number): { top: number; right: number; width: number } {
  return {
    top: Math.round(slot.top + 12),
    right: Math.max(0, Math.round(viewportWidth - (slot.left + slot.width) + 12)),
    width: Math.max(220, Math.min(CARD_W, Math.round(slot.width - 24))),
  };
}
