// THE PANEL KEEPS ITS LAST CHATS (Akshil, 2026-11-30: "we cache our chats
// when we do the hover/click preview window A thing; let's do the same kind of
// caching for the expanded sidebar so it is fast when switching"). Window A's
// rule (RailPeek `kept`, PEEK_KEEP): the chats the panel showed last stay
// MOUNTED, hidden and inert, newest first, up to PANEL_CHAT_KEEP — so a ring
// click back to one of them shows it as it was left (its transcript, scroll,
// composer words) with no mount, no history fetch, no first paint.
//
// A SEAT IS ONE MOUNT: an id (the params store's mount token, panel-params),
// its file and its query. The query is the chat's own while it shows (the
// host writes it on every own write) and HELD while it is hidden: a hidden
// seat's store reads it and writes into it, never into `_right`, so it never
// sees another chat's `session_id` and never writes over the chat on screen.
//
// WHICH SEAT A VIEW GETS (`stepSeats`):
//   - the chat's own write: the shown seat's query follows it;
//   - an outside change to a chat a hidden seat holds (same file and session,
//     or the same queued entry), by a door that names only WHICH chat: that
//     seat shows, and its held query becomes the view's (`query`) — a ring's
//     `session_id=S` does not wipe the `split` the reader left it on;
//   - a door naming only a run that already became its session (the host's
//     `adopted`, workspace-lib `adoptedRun`) names that chat: a hidden seat
//     holding it shows, as `sameRight` treats it as the chat on screen;
//   - anything else — a door naming a turn (`msg`) or a run not yet a
//     session, the chat on screen asked for again with other params from
//     outside (Back inside one chat), a staged ask — is a NEW mount, as
//     before this keep: the old seat of that chat goes AT ONCE (one mount per
//     chat: two would both stream its turn).
// A hidden seat's own write that comes to name a chat another seat holds (a
// queued chat starting as the session a ring click just mounted) drops the
// hidden seat (`holdQuery`): the same one-mount-per-chat rule.
// A seat that names no chat (a Claude home before its first send) cannot be
// asked for again, so it is not kept once hidden.
import { PEEK_KEEP } from "@shell/claude-rail/rail-peek-lib";

/** How many chat mounts the panel keeps, the shown one included: window A's
 *  own number. */
export const PANEL_CHAT_KEEP = PEEK_KEEP;

export interface ChatSeat {
  /** The mount token (panel-params): unique per mount, never reused. */
  id: string;
  /** Creation order: the panel draws seats in it, so a reorder never moves a
   *  mounted chat in the DOM (a move resets its scroll). */
  n: number;
  file: string;
  /** The chat's query (no `?`): live while shown, held while hidden. */
  query: string;
}

export interface ChatSeats {
  /** Newest first. */
  seats: readonly ChatSeat[];
  /** The seat the panel shows, or null (another view, or closed). */
  shown: string | null;
}

export const NO_SEATS: ChatSeats = { seats: [], shown: null };

/** WHICH chat a seat holds: its file and session, or its queued entry. Null
 *  for a home with no conversation. */
export function seatIdent(file: string, query: string): string | null {
  const p = new URLSearchParams(query.replace(/^\?/, ""));
  const sid = p.get("session_id");
  if (sid) return file + "\u0000s:" + sid;
  const queued = p.get("queued");
  return queued ? file + "\u0000q:" + queued : null;
}

/** A door that names only which chat (header): no run, no turn to open at. */
export function plainDoor(query: string): boolean {
  const p = new URLSearchParams(query.replace(/^\?/, ""));
  return !p.get("run") && !p.get("msg");
}

/** The session a run became (the host's `runSessions`), if it did. */
export type RunAdopted = (run: string) => string | undefined;

/** WHICH chat a VIEW names: its `seatIdent`, or for a door naming only a run,
 *  the session that run became (`adopted`); `byRun` says it came that way. */
function viewIdent(file: string, query: string, adopted?: RunAdopted): { ident: string | null; byRun: boolean } {
  const ident = seatIdent(file, query);
  if (ident || !adopted) return { ident, byRun: false };
  const run = new URLSearchParams(query.replace(/^\?/, "")).get("run");
  const sid = run ? adopted(run) : undefined;
  return sid ? { ident: seatIdent(file, "session_id=" + encodeURIComponent(sid)), byRun: true } : { ident: null, byRun: false };
}

/** `how`: the shown chat's own write, a change from outside, or a change
 *  that must mount anew (a staged ask). */
export type SeatHow = "own" | "outside" | "fresh";

export interface SeatStep extends ChatSeats {
  /** The query the host's view must now hold (a kept seat's own), or null:
   *  the view's stands. */
  query: string | null;
}

/** The seats after the panel's view became `view` (null: not a chat).
 *  `adopted`: the session a run became (header). */
export function stepSeats(
  cur: ChatSeats,
  view: { file: string; query: string } | null,
  how: SeatHow,
  next: () => { id: string; n: number },
  adopted?: RunAdopted,
  max = PANEL_CHAT_KEEP,
): SeatStep {
  const shownSeat = cur.seats.find((s) => s.id === cur.shown) ?? null;
  let seats = cur.seats.slice();
  let shown: string | null = null;
  let query: string | null = null;
  if (view) {
    const { ident, byRun } = viewIdent(view.file, view.query, adopted);
    if (how === "own" && shownSeat && shownSeat.file === view.file) {
      seats = seats.map((s) => (s === shownSeat ? { ...s, query: view.query } : s));
      shown = shownSeat.id;
    } else if (how !== "fresh" && shownSeat && shownSeat.file === view.file && shownSeat.query === view.query) {
      shown = shownSeat.id;
    } else {
      const kept =
        how === "outside" && ident && (plainDoor(view.query) || (byRun && !new URLSearchParams(view.query).get("msg")))
          ? seats.find((s) => s !== shownSeat && seatIdent(s.file, s.query) === ident)
          : undefined;
      if (kept) {
        shown = kept.id;
        seats = [kept, ...seats.filter((s) => s !== kept)];
        if (kept.query !== view.query) query = kept.query;
      } else {
        const made = next();
        seats = [{ id: made.id, n: made.n, file: view.file, query: view.query }, ...seats];
        shown = made.id;
      }
    }
    // One seat per chat: the shown one wins (a home's first send can name a
    // chat another seat already holds; a run's door, the session it became).
    const shownIdent = viewIdent(view.file, query ?? view.query, adopted).ident;
    if (shownIdent) seats = seats.filter((s) => s.id === shown || seatIdent(s.file, s.query) !== shownIdent);
  }
  // The shown seat first (newest), then the hidden ones that name a chat.
  seats = seats.filter((s) => s.id === shown || seatIdent(s.file, s.query) !== null);
  if (shown) {
    const i = seats.findIndex((s) => s.id === shown);
    if (i > 0) seats = [seats[i], ...seats.slice(0, i), ...seats.slice(i + 1)];
  }
  seats = seats.slice(0, Math.max(1, max));
  return { seats, shown, query };
}

/** A hidden seat's held query, or null when `id` is shown or not kept. */
export function heldQuery(cur: ChatSeats, id: string): string | null {
  if (id === cur.shown) return null;
  return cur.seats.find((s) => s.id === id)?.query ?? null;
}

/** …and a hidden seat's own write, into its held query. Unchanged (the same
 *  object) when `id` is shown or not kept. A write that comes to name a chat
 *  another seat holds DROPS this seat: one mount per chat (header). */
export function holdQuery(cur: ChatSeats, id: string, query: string): ChatSeats {
  if (id === cur.shown) return cur;
  const at = cur.seats.findIndex((s) => s.id === id);
  if (at === -1 || cur.seats[at].query === query) return cur;
  const ident = seatIdent(cur.seats[at].file, query);
  if (ident && cur.seats.some((s) => s.id !== id && seatIdent(s.file, s.query) === ident)) {
    return { seats: cur.seats.filter((s) => s.id !== id), shown: cur.shown };
  }
  const seats = cur.seats.slice();
  seats[at] = { ...seats[at], query };
  return { seats, shown: cur.shown };
}

/** The seats in the order the panel draws them: creation order (header). */
export function drawOrder(cur: ChatSeats): ChatSeat[] {
  return cur.seats.slice().sort((a, b) => a.n - b.n);
}
