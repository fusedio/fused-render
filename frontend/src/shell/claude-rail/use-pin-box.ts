// A PINNED WINDOW ALWAYS HAS A BOX (rail-slots-lib `defaultPinBox`; free
// pins). The pin's press freezes the card where it stands, so a pin has a
// position from its first frame — except a pin made in another document of
// the window, or a press that found no card to freeze. While such a pin is
// up it is given its section's place beside the rail, before paint: the
// chassis draws a pinned card only where it floats. EACH PIN HAS ITS OWN BOX (owner, 2026-11-24: many pins), kept
// under the pin's id (rail-move-store).
import { useLayoutEffect, useSyncExternalStore } from "react";
import { viewportOf, type RailWindow } from "./rail-move-lib";
import { commitWindowBox, subscribeWindowPos, windowPos, type MoveKey } from "./rail-move-store";
import { defaultPinBox } from "./rail-slots-lib";

/** The pinned windows' DOM id stems (the non-pins keep the ids they always
 *  had): one id per pinned card now (many pins) — the stem and the card's
 *  slot id, `pinDomId`. Every pinned chat card also says its pin's id in
 *  `data-pin-id`. */
export const PIN_A_ID = "claude-rail-pin-a";
export const PIN_B_ID = "claude-rail-pin-b";
export const PIN_BOT_ID = "claude-rail-pin-bot";
export function pinDomId(stem: string, slot: string): string {
  return `${stem}-${slot}`;
}

/** `up`: pin `pinId`'s card (of section `win`) wants to stand. True once it
 *  has a position — the card is mounted only then: the chassis places and
 *  SHOWS a card on its first frame, and one mounted with nowhere to float
 *  would be placed against a ring it does not have and never shown. */
export function usePinHasBox(win: RailWindow, pinId: MoveKey | null, up: boolean, rail: HTMLElement | null): boolean {
  const key = pinId ?? win;
  const placed = useSyncExternalStore(
    subscribeWindowPos,
    () => windowPos(key) !== null,
    () => true,
  );
  useLayoutEffect(() => {
    if (!up || placed || pinId === null) return;
    const r = rail?.getBoundingClientRect();
    commitWindowBox(key, defaultPinBox(win, r ? { left: r.left, top: r.top, width: r.width, height: r.height } : null, viewportOf(window)));
  }, [key, win, pinId, up, placed, rail]);
  return placed;
}
