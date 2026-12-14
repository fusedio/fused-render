// Desktop notifications, the document.title prefix and tab-visibility bookkeeping (OpenBot chat.js).
import type { Bot, BotEvent } from "./api";
import { cur, eventsOf, getState, markSeenAtEnd, markShown, needsYou, select, soundsOn, touch, unreadCount } from "../state/store";
import { handoverAsk } from "./derive";
import { botsMounted } from "./root";
import { BOTS_TITLE_MARK, botHref, parseBotsPath } from "../routes";
import { isPageHidden, TAB_VISIBILITY_EVENT } from "@platform/lib/pause-while-hidden";
import { readerHere, subscribeReaderHere } from "@platform/lib/reader-here";
import { openInWorkspace } from "@platform/lib/workspace-bridge";

export const NOTIFY_ROLES: Record<string, string> = { question: "asks you", approval: "needs approval", done: "finished", error: "hit an error" };
let notifyOk: boolean | null = null;

/** Ask for notification permission once (first click anywhere). */
export function askNotify(): void {
  if (notifyOk !== null || !("Notification" in window)) return;
  if (Notification.permission === "granted") { notifyOk = true; return; }
  if (Notification.permission === "denied") { notifyOk = false; return; }
  Notification.requestPermission().then((p) => { notifyOk = p === "granted"; }).catch(() => { notifyOk = false; });
}

/** Only for bots you are not looking at (or when this tab is hidden — the window, or the page's workspace tab while
 *  another tab is shown, SPEC §56 WS-50): the newest notify-worthy event of a poll. */
export function notifyEvents(bot: Bot, evs: BotEvent[]): void {
  if (bot.id === getState().sel && !isPageHidden()) return;
  const ev = evs.filter((e) => e.role in NOTIFY_ROLES).pop();
  if (!ev) return;
  if (notifyOk && "Notification" in window) {
    try {
      // A hand-off line (docs §11) is about the other bot: "<Bot> needs you at the laptop" / "<Bot> finished", not Super Bot.
      const who = ev.source === "handoff" && ev.handoff?.target_name ? ev.handoff.target_name : bot.name;
      const n = new Notification(`${who} ${NOTIFY_ROLES[ev.role]}`, { body: ev.text.slice(0, 160), tag: "bot-" + bot.id, silent: ev.role !== "question" });
      n.onclick = () => { window.focus(); showBotFromNotice(bot.id); n.close(); };
    } catch { /* notifications unavailable */ }
  }
}

/** A notification's click: that bot's chat, on screen. In a workspace tab (SPEC §56 WS-50) the page may be a tab the
 *  reader is not looking at, and a select here would move — and mark read — a hidden tab: the host opens the Bots tab
 *  on that bot by its open rules instead, showing it first, so the chat is marked read only once it is seen (the
 *  route change, or the tab's showing, does that). Anywhere else, the page's own select. `inWorkspace` is the
 *  bridge's door (false outside a workspace frame), a parameter for the tests. */
export function showBotFromNotice(id: string, inWorkspace: (href: string) => boolean = openInWorkspace): void {
  if (inWorkspace(botHref(id))) return;
  select(id);
}

/** A bot asked for you in its browser (control_by "bot"; the store's poll diff): the OS notification, under the same
 *  rule as notifyEvents (a bot you are not looking at, or this tab hidden). Not silent: the hand-over is the alarm. */
export function notifyHandover(bot: Bot): void {
  if (bot.id === getState().sel && !isPageHidden()) return;
  if (!notifyOk || !("Notification" in window)) return;
  try {
    const n = new Notification(`${bot.name} needs you in the browser`, { body: (handoverAsk(bot, eventsOf(bot.id)) || "").slice(0, 160), tag: "bot-" + bot.id, silent: false });
    n.onclick = () => { window.focus(); showBotFromNotice(bot.id); n.close(); };
  } catch { /* notifications unavailable */ }
}

let audio: AudioContext | null = null;
/** Two short sine notes (660 → 880 Hz) on a bot-initiated hand-over; no asset. Off with the Sounds pref. */
export function chime(): void {
  if (!soundsOn()) return;
  try {
    const AC = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return;
    const ctx = audio || (audio = new AC());
    if (ctx.state === "suspended") void ctx.resume().catch(() => {});
    const t0 = ctx.currentTime + 0.01;
    [660, 880].forEach((f, i) => {
      const o = ctx.createOscillator(), g = ctx.createGain(), s = t0 + i * 0.12;
      o.type = "sine"; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, s);
      g.gain.exponentialRampToValueAtTime(0.15, s + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, s + 0.12);
      o.connect(g).connect(ctx.destination);
      o.start(s); o.stop(s + 0.13);
    });
  } catch { /* no audio */ }
}

// The title itself is the shell's (useDocumentTitle: "Bots – Fused Render"); this page only PREFIXES it, the way
// FusedBot's "? FusedBot" / "(n) FusedBot" did, and takes the prefix off again when the route unmounts.
// The marks are BOTS_TITLE_MARK (routes.ts), where a workspace tab's label reads past them.
const baseTitle = (): string => document.title.replace(BOTS_TITLE_MARK, "");

/** "● <title>" when a bot needs you in its browser, "? <title>" when another bot waits on you, "(n) <title>" for n bots with unread messages. */
export function updateTitle(): void {
  if (!botsMounted()) return;  // a poll that lands after the route unmounted must not prefix another page's title
  const S = getState();
  const n = S.bots.reduce((a, b) => a + (unreadCount(b) ? 1 : 0), 0);
  const q = S.bots.some((b) => b.status === "waiting" && b.id !== S.sel);
  const next = (S.bots.some(needsYou) ? "● " : q ? "? " : n ? `(${n}) ` : "") + baseTitle();
  if (next !== document.title) document.title = next;
}

/** Is bot `id`'s chat what this page shows right now: the page on screen, and its address that bot's? */
export function shownBotIs(id: string, pathname: string = location.pathname, hidden: boolean = isPageHidden()): boolean {
  const at = parseBotsPath(pathname);
  return !hidden && at.kind === "bot" && at.id === id;
}

/** Install the first-click permission ask and the visibility handler. Returns the teardown. */
export function installNotify(): () => void {
  const onVis = () => {
    const b = cur();
    // Coming back to the tab only updates the unread bookkeeping; the "new" rule stays where it was when you opened this bot.
    // A mark held for the tab's showing (SPEC §56 WS-50; the window came back with the tab already shown) is spent
    // only on the bot's chat, by `markShown`, which places its "New" rule first.
    // …and only with the reader HERE (reader-here, D1631): visible is not enough, the app must be in front.
    if (readerHere() && b) { if (shownBotIs(b.id)) markShown(b); else markSeenAtEnd(b.id, b.seq); }
    touch();
  };
  document.addEventListener("click", askNotify, { once: true });
  document.addEventListener("visibilitychange", onVis);

  // …and the page's workspace tab shown again (SPEC §56 WS-50; the host also says so on every load of the frame): the
  // window never stopped being visible. Only where a bot's chat is what the page shows — on its Tasks or Apps the
  // chat is off screen, the rule pollOnce keeps for its own first mark.
  //
  // NOT AT ONCE: the host shows the tab and THEN moves it (a notification's click, a pinned bot's Open: `activate`,
  // then the hop), so at the event the page still names the bot it was left on — and marking that one read cleared
  // unread nobody had seen (Bugbot on #2600). A tick later the address is the bot the reader was brought to; the mark
  // goes only to the bot that is BOTH selected and in the address, and the selection moving marks the new one itself.
  let shownTimer: number | null = null;
  const onTabVis = () => {
    touch();
    if (shownTimer !== null) window.clearTimeout(shownTimer);
    shownTimer = window.setTimeout(() => {
      shownTimer = null;
      const b = cur();
      if (b && shownBotIs(b.id)) markShown(b);
    }, 0);
  };
  window.addEventListener(TAB_VISIBILITY_EVENT, onTabVis);
  // The app coming back to the front with the page already on screen (reader-here, D1631): what landed meanwhile is
  // read now, by the same deferred path (a commit, so Thread's own end-of-thread mark runs too).
  const offReader = subscribeReaderHere(onTabVis);
  return () => {
    offReader();
    document.removeEventListener("click", askNotify);
    document.removeEventListener("visibilitychange", onVis);
    window.removeEventListener(TAB_VISIBILITY_EVENT, onTabVis);
    if (shownTimer !== null) window.clearTimeout(shownTimer);
    document.title = baseTitle();
  };
}
