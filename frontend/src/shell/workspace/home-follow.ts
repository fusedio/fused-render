// THE PANEL'S EMPTY HOME FOLLOWS THE ACTIVE TAB'S (WorkspaceHost; owner,
// 2026-12-07) — and does so BEFORE THE SWITCH IS PAINTED (owner, 2026-12-14:
// "header of sidebar and ask ai button flashes"). A layout effect: its state
// update renders in the same task as the switch, so the first frame that
// shows the new tab already shows its home. As a passive effect the update
// it made ran at a lower priority than the click's render, and a frame was
// painted between — the new tab beside the old tab's home, "Ask AI" live
// over it (the home on screen was not this tab's), then greyed again, and
// the old home's head restyled for the new page before it went.
import { useLayoutEffect, useRef } from "react";

/** Calls `follow(home)` each time the active tab's home changes once it is
 *  known (`known`). Not for the first known home: that is where the panel
 *  already stands, not a change.
 *
 *  A FOLLOW HELD BACK (`follow` answers false: a leave guard, a draft in the
 *  box, D1663) is OWED: asked again on the next tab switch (`tab`), even when
 *  that tab's home is the same one — Home then Tasks both read the default
 *  folder (CodeRabbit on #2931) — and never the moment the box empties. */
export function useHomeFollow(
  home: string,
  known: boolean,
  follow: (home: string) => boolean | void,
  tab?: string,
): void {
  const seen = useRef<string | null>(known ? home : null);
  const owed = useRef(false);
  const live = useRef(follow);
  live.current = follow;
  useLayoutEffect(() => {
    if (!known) return;
    if (seen.current === home && !owed.current) return;
    const first = seen.current === null;
    seen.current = home;
    if (first) return;
    owed.current = live.current(home) === false;
  }, [home, known, tab]);
}
