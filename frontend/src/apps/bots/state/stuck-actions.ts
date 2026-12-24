// A RED BOT'S RETRY AND IGNORE, ONE COPY FOR EVERY PLACE THAT OFFERS THEM (D1669, D1699): the banner above its
// composer (components/Composer, on the Bots page and in the left bar's card) and every menu of the bot — the Bots
// page's row right-click and preview ☰ (components/BotMenu), and a left-bar face's right-click (shell rail-menu-lib
// `botRingRows`). Shown only while the bot is in `error` (platform/lib/bot-status `botFailed`); Retry only when the
// failed task is known to be one message typed here (lib/derive `botStuck`), exactly as the banner decides.
import { announceBotsChanged } from "@platform/lib/botsPulse";
import { StuckNotLanded } from "@platform/ui/StuckBanner";
import { api, markBotSeen, type Bot } from "../lib/api";
import { botStuck, IGNORE_NOT_LANDED } from "../lib/derive";
import { botById, eventsOf, markSeen, poll, setBase } from "./store";

/** The banner's verdict for a bot as this store holds it: null unless it is in `error`. `status` overrides the
 *  store's word (a left-bar face reads the pulse, which can be a poll ahead). */
export function stuckNow(id: string, status?: string): { line: string; retry: string | null } | null {
  const b = botById(id);
  if (!b || b.expert) return null;
  return botStuck({ ...b, ...(status !== undefined ? { status: status as Bot["status"] } : {}) }, eventsOf(id));
}

/** Whether this store's events for the bot are as new as `seq` says (the pulse row's): only then can Retry's text be
 *  read off them. Off the Bots page nothing feeds the store unless a bot card is up, so a menu asks first. */
export const stuckKnown = (id: string, seq: number): boolean => {
  const b = botById(id);
  return !!b && b.seq >= seq;
};

/** Bring the store's events for this bot up to `seq` (one poll — what the bot card's own feed does), giving up after
 *  `capMs` so a menu never waits long on it: then it opens without Retry. */
export async function loadStuck(id: string, seq: number, capMs = 1200): Promise<void> {
  if (stuckKnown(id, seq)) return;
  await Promise.race([poll().catch(() => {}), new Promise((r) => setTimeout(r, capMs))]);
}

/** RETRY: the failed task's own text sent again, as the composer sends it. `screen` is what that send would say about
 *  the page behind the chat ("" clears the last note; left out, the bot keeps the one the failed task carried). The
 *  bot's "New" rule and read mark move to now, so its answer reads as new. */
export async function retryBot(b: Pick<Bot, "id" | "seq">, text: string, screen?: string): Promise<void> {
  setBase(b.id, b.seq);
  markSeen(b.id, b.seq);
  await api.send(b.id, text, null, undefined, undefined, screen, screen === undefined);
  announceBotsChanged();
  await poll();
}

/** IGNORE: `POST /api/bots/<id>/ignore` settles the error to idle on the server, so every dot and list agrees; it is
 *  "mark as read" too (owner: "ignore them from inbox 'mark as read' equivalent"). Throws StuckNotLanded when the
 *  answer still says `error` (the task thread was still closing). */
export async function ignoreBot(b: Pick<Bot, "id" | "seq">): Promise<void> {
  const out = await api.ignore(b.id);
  if (out?.status === "error") throw new StuckNotLanded(IGNORE_NOT_LANDED);
  markSeen(b.id, b.seq);
  // Every left-bar ring, here and in every other document (a second tab, the shell around a card), asks now — once
  // the read mark is on the server too, so their answer is not still "unread" (markSeen's own POST is
  // fire-and-forget; the server never lowers the mark, so a second one is harmless).
  await markBotSeen(b.id, b.seq).catch(() => {});
  announceBotsChanged();
  await poll();
}
