import { describe, expect, test } from "bun:test";
import {
  drawOrder,
  heldQuery,
  holdQuery,
  NO_SEATS,
  PANEL_CHAT_KEEP,
  plainDoor,
  seatIdent,
  stepSeats,
  type ChatSeats,
  type SeatHow,
} from "./panel-chats";

function maker() {
  let n = 0;
  return () => {
    n += 1;
    return { id: "chat-" + n, n };
  };
}

function walk(steps: [{ file: string; query: string } | null, SeatHow][], adopted?: (run: string) => string | undefined) {
  const next = maker();
  let cur: ChatSeats = NO_SEATS;
  const out: ReturnType<typeof stepSeats>[] = [];
  for (const [view, how] of steps) {
    const s = stepSeats(cur, view, how, next, adopted);
    cur = { seats: s.seats, shown: s.shown };
    out.push(s);
  }
  return { cur, out };
}

const A = { file: "/p", query: "session_id=a" };
const B = { file: "/p", query: "session_id=b" };

describe("the panel's kept chat mounts", () => {
  test("a chat is its file and its session, or its queued entry; a home is none", () => {
    expect(seatIdent("/p", "session_id=a&split=1")).toBe(seatIdent("/p", "session_id=a"));
    expect(seatIdent("/p", "session_id=a")).not.toBe(seatIdent("/q", "session_id=a"));
    expect(seatIdent("/p", "queued=e1")).not.toBeNull();
    expect(seatIdent("/p", "backend=codex")).toBeNull();
    expect(plainDoor("session_id=a&backend=claude")).toBe(true);
    expect(plainDoor("session_id=a&run=r")).toBe(false);
    expect(plainDoor("session_id=a&msg=m")).toBe(false);
  });

  test("switching back to a chat shows its kept mount, with the query it was left on", () => {
    const { cur, out } = walk([
      [A, "outside"],
      [{ file: "/p", query: "session_id=a&split=1" }, "own"],
      [B, "outside"],
      [A, "outside"],
    ]);
    expect(out[0].shown).toBe("chat-1");
    expect(out[2].shown).toBe("chat-2");
    // A again: the first mount, not a third — and the view takes its split.
    expect(out[3].shown).toBe("chat-1");
    expect(out[3].query).toBe("session_id=a&split=1");
    expect(cur.seats.map((s) => s.id)).toEqual(["chat-1", "chat-2"]);
    // Drawn in the order they were made, whichever shows.
    expect(drawOrder(cur).map((s) => s.id)).toEqual(["chat-1", "chat-2"]);
  });

  test("a door naming a run or a turn, or the shown chat asked for anew, mounts again", () => {
    const run = walk([
      [A, "outside"],
      [B, "outside"],
      [{ file: "/p", query: "session_id=a&msg=m1" }, "outside"],
    ]);
    expect(run.cur.shown).toBe("chat-3");
    // One mount per chat: the old one of A went.
    expect(run.cur.seats.map((s) => s.id)).toEqual(["chat-3", "chat-2"]);
    // Back inside the chat on screen (its query moved from outside): new mount.
    const back = walk([
      [{ file: "/p", query: "session_id=a&split=1" }, "outside"],
      [A, "outside"],
    ]);
    expect(back.cur.seats.map((s) => s.id)).toEqual(["chat-2"]);
    // A staged ask on the home that shows: new mount; the old home is not kept.
    const ask = walk([
      [{ file: "/p", query: "" }, "outside"],
      [{ file: "/p", query: "" }, "fresh"],
    ]);
    expect(ask.cur.seats.map((s) => s.id)).toEqual(["chat-2"]);
  });

  test("hidden: a home is dropped, a chat kept; the panel closing keeps them", () => {
    const { cur } = walk([
      [{ file: "/p", query: "" }, "outside"],
      [A, "outside"],
      [null, "outside"],
    ]);
    expect(cur.shown).toBeNull();
    expect(cur.seats.map((s) => s.id)).toEqual(["chat-2"]);
  });

  test("a home's first send names its chat: one seat for it, the shown one", () => {
    const { cur } = walk([
      [A, "outside"],
      [{ file: "/p", query: "" }, "outside"],
      [A, "own"],
    ]);
    expect(cur.shown).toBe("chat-2");
    expect(cur.seats.map((s) => s.id)).toEqual(["chat-2"]);
  });

  test("keeps at most PANEL_CHAT_KEEP, the oldest leaving first", () => {
    const views = Array.from({ length: PANEL_CHAT_KEEP + 2 }, (_, i) => ({ file: "/p", query: "session_id=s" + i }));
    const { cur } = walk(views.map((v) => [v, "outside"] as [typeof v, SeatHow]));
    expect(cur.seats.length).toBe(PANEL_CHAT_KEEP);
    expect(cur.seats[0].id).toBe(cur.shown ?? "");
    expect(cur.seats.map((s) => s.query)).toEqual(views.slice(-PANEL_CHAT_KEEP).reverse().map((v) => v.query));
  });

  test("a hidden seat's query is held for it; the shown one has none", () => {
    const { cur } = walk([
      [A, "outside"],
      [B, "outside"],
    ]);
    expect(heldQuery(cur, "chat-1")).toBe("session_id=a");
    expect(heldQuery(cur, "chat-2")).toBeNull();
    expect(heldQuery(cur, "chat-9")).toBeNull();
    const after = holdQuery(cur, "chat-1", "session_id=a&split=2");
    expect(heldQuery(after, "chat-1")).toBe("session_id=a&split=2");
    expect(holdQuery(cur, "chat-2", "x")).toBe(cur);
    expect(holdQuery(cur, "chat-9", "x")).toBe(cur);
  });

  test("a hidden queued chat that starts as a session another seat holds is dropped", () => {
    // Queued chat Q shows, then the reader clicks S's ring: a new mount for S.
    const { cur } = walk([
      [{ file: "/p", query: "queued=e1" }, "outside"],
      [{ file: "/p", query: "session_id=s" }, "outside"],
    ]);
    expect(cur.seats.map((s) => s.id)).toEqual(["chat-2", "chat-1"]);
    // Q starts, hidden, and names S: two mounts of S would both stream it.
    const after = holdQuery(cur, "chat-1", "session_id=s");
    expect(after.seats.map((s) => s.id)).toEqual(["chat-2"]);
    expect(after.shown).toBe("chat-2");
    expect(heldQuery(after, "chat-1")).toBeNull();
    // A write naming a chat no other seat holds is only held.
    expect(holdQuery(cur, "chat-1", "session_id=t").seats.map((s) => s.id)).toEqual(["chat-2", "chat-1"]);
  });

  test("a run's door finds the seat holding the session that run became", () => {
    const adopted = (run: string) => (run === "r1" ? "a" : undefined);
    // A (the run r1 became) kept hidden behind B; the run's door shows it.
    const reuse = walk(
      [
        [A, "outside"],
        [B, "outside"],
        [{ file: "/p", query: "run=r1" }, "outside"],
      ],
      adopted,
    );
    expect(reuse.cur.shown).toBe("chat-1");
    expect(reuse.out[2].query).toBe("session_id=a");
    expect(reuse.cur.seats.map((s) => s.id)).toEqual(["chat-1", "chat-2"]);
    // A run's door at a turn mounts anew, and A's old seat goes at once.
    const turn = walk(
      [
        [A, "outside"],
        [B, "outside"],
        [{ file: "/p", query: "run=r1&msg=m1" }, "outside"],
      ],
      adopted,
    );
    expect(turn.cur.shown).toBe("chat-3");
    expect(turn.cur.seats.map((s) => s.id)).toEqual(["chat-3", "chat-2"]);
    // A run that became no session yet: a new mount, A kept.
    const unknown = walk(
      [
        [A, "outside"],
        [B, "outside"],
        [{ file: "/p", query: "run=r2" }, "outside"],
      ],
      adopted,
    );
    expect(unknown.cur.shown).toBe("chat-3");
    expect(unknown.cur.seats.map((s) => s.id)).toEqual(["chat-3", "chat-2", "chat-1"]);
  });
});
