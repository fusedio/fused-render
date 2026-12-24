// A BOT'S STATUS, ONE MODEL FOR EVERY SURFACE (D1691; owner, 2026-12-15:
// "status inconsistency should be fixed"). The Bots page, Home's Bots card,
// the left bar's faces and their cards and menus, the left +'s list, ⌘K, the
// ⌥Space launcher and the menu-bar Dock all read a bot's status through these
// two functions, so a bot in `error` is red and says "error" everywhere — not
// green and "running" in ⌘K, nor "Something went wrong" on Home.
//
// Pure, no DOM and no React: the native launcher and Dock pages import it as
// they are. The dot's look is platform/ui/BotDot (bot-dot.css).

export type BotDotKind = "progress" | "blocked" | "unread";

/** A dot's meaning, as its tooltip says it. */
export const BOT_DOT_WORDS: Record<BotDotKind, string> = {
  progress: "In progress",
  blocked: "Blocked",
  unread: "Unread",
};

/** The dot a bot's icon wears, or null for none (D1639). `running` is in
 *  progress; `waiting` (it asked the reader something) and `error` are
 *  blocked, the lanes the left +'s list seats them in (D1630); anything else
 *  is done, and wears a dot only for something unread. `blocked`: a fact the
 *  status does not say (a bot that handed its browser to the reader). */
export function botDot(status: string | null | undefined, unread: boolean, blocked = false): BotDotKind | null {
  if (blocked) return "blocked";
  if (status === "running") return "progress";
  if (status === "waiting" || status === "error") return "blocked";
  return unread ? "unread" : null;
}

/** A BOT THAT ENDED ITS LAST TASK IN AN ERROR (D1669): the one state Retry
 *  and Ignore act on — the banner above its composer, and every menu of the
 *  bot (D1699; owner, 2026-12-15: "only add bots right click Ignore / Retry if
 *  it is in that state. If not then we don't show those options"). `waiting`
 *  is blocked too, but on a card in its chat that answers it: not this. */
export function botFailed(status: string | null | undefined): boolean {
  return status === "error";
}

/** THE WORDS for a bot's status, on every surface that says one: the Bots
 *  page's own vocabulary (apps/bots lib/derive `statusLabel`, which adds the
 *  step). Idle is the absence of a status and says nothing ("" — Home's
 *  "Idle • idle", a card's "idle" over a red error the reader already
 *  ignored). An unknown word is shown as it came. */
export function botStatusWords(status: string | null | undefined): string {
  switch (status) {
    case "waiting":
      return "waiting for you";
    case "running":
      return "running";
    case "paused":
      return "paused";
    case "error":
      return "error";
    case "idle":
    case "":
    case null:
    case undefined:
      return "";
    default:
      return status;
  }
}
