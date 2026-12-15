// A BOT'S STATUS DOT, ONE RULE FOR EVERY BOT ICON (D1639; Akshil, 2026-12-13:
// "in the bot icon, we have a dot green for unread. in progress blinking
// yellow dot. and if it is blocked then red. if it is done then no dot. fix
// this in list in + and in bots sidebar all places where we see bot icons").
// In progress outranks blocked outranks unread: the dot says what the bot is
// doing now before what it left behind. The rule itself is
// platform/lib/bot-status `botDot` (D1691), which ⌘K and the launcher draw too.
import "./bot-dot.css";
import { botDot } from "@platform/lib/bot-status";

export { BOT_DOT_WORDS, botDot, type BotDotKind } from "@platform/lib/bot-status";

export function BotDot({ status, unread, blocked, title }: { status: string | null | undefined; unread: boolean; blocked?: boolean; title?: string }) {
  const kind = botDot(status, unread, blocked);
  if (!kind) return null;
  return <span className={"bot-dot is-" + kind} data-bot-dot={kind} title={title} aria-hidden={title ? undefined : "true"} />;
}
