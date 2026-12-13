// A BOT'S STATUS DOT, ONE RULE FOR EVERY BOT ICON (D1639; Akshil, 2026-12-13:
// "in the bot icon, we have a dot green for unread. in progress blinking
// yellow dot. and if it is blocked then red. if it is done then no dot. fix
// this in list in + and in bots sidebar all places where we see bot icons").
// In progress outranks blocked outranks unread: the dot says what the bot is
// doing now before what it left behind.
import "./bot-dot.css";

export type BotDotKind = "progress" | "blocked" | "unread";

export const BOT_DOT_WORDS: Record<BotDotKind, string> = {
  progress: "In progress",
  blocked: "Blocked",
  unread: "Unread",
};

/** The dot a bot's icon wears, or null for none. `running` is in progress;
 *  `waiting` (it asked the reader something) and `error` are blocked, the
 *  lanes the left +'s list seats them in (D1630); anything else is done, and
 *  wears a dot only for something unread. `blocked`: a fact the status does
 *  not say (a bot that handed its browser to the reader). */
export function botDot(status: string | null | undefined, unread: boolean, blocked = false): BotDotKind | null {
  if (blocked) return "blocked";
  if (status === "running") return "progress";
  if (status === "waiting" || status === "error") return "blocked";
  return unread ? "unread" : null;
}

export function BotDot({ status, unread, blocked, title }: { status: string | null | undefined; unread: boolean; blocked?: boolean; title?: string }) {
  const kind = botDot(status, unread, blocked);
  if (!kind) return null;
  return <span className={"bot-dot is-" + kind} data-bot-dot={kind} title={title} aria-hidden={title ? undefined : "true"} />;
}
