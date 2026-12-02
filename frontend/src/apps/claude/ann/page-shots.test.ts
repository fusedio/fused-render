import { describe, expect, test } from "bun:test";

import { createPageShots, staleLettersNote, type PageShot, type PageShotTaken } from "./page-shots";
import type { Annotation } from "./types";

const note = (id: string, page?: string, label?: string): Annotation => ({
  id,
  content: id,
  createdAt: 1,
  ...(page === undefined ? {} : { page }),
  ...(label ? { label } : {}),
});

function bitmap(onRelease?: () => void): PageShotTaken["pane"] {
  let width = 10;
  const canvas = {
    get width() {
      return width;
    },
    set width(v: number) {
      width = v;
      if (v === 0) onRelease?.();
    },
    height: 10,
  };
  return {
    canvas: canvas as unknown as CanvasImageSource,
    width: 10,
    height: 10,
    blanks: [],
    styled: 0,
    incomplete: false,
    imagesMissing: 0,
  };
}

/** A hand-cranked clock: each timer set is its own registration (an id),
 *  `run()` fires every one still armed. */
function rig(opts: { busy?: () => boolean } = {}) {
  let page: string | null = "a";
  /** Bumped on every page change, as the host's page reads are. */
  let epoch = 0;
  let pending: Annotation[] = [];
  const timers = new Map<number, () => void>();
  const cleared: number[] = [];
  let seq = 0;
  const takes: string[][] = [];
  let gate: Promise<void> | null = null;
  /** Resolves when a bitmap a capture handed back is let go. */
  let released!: () => void;
  const release = new Promise<void>((res) => (released = res));
  const shots = createPageShots({
    page: () => page,
    epoch: () => epoch,
    pending: () => pending,
    letter: (n) => "L" + pending.indexOf(n),
    take: async (notes) => {
      takes.push(notes.map((n) => n.id));
      if (gate) await gate;
      const spots: PageShotTaken["spots"] = {};
      for (const n of notes) spots[n.id] = { x: 1, y: 2 };
      return { pane: bitmap(released), via: "native", caveats: [], spots };
    },
    ...(opts.busy ? { busy: opts.busy } : {}),
    setTimer: (fn) => {
      seq += 1;
      timers.set(seq, fn);
      return seq;
    },
    clearTimer: (id) => {
      cleared.push(id as number);
      timers.delete(id as number);
    },
    now: () => 42,
  });
  return {
    shots,
    takes,
    /** The registrations armed now, and the ones cancelled so far. */
    timerIds: () => [...timers.keys()],
    cleared,
    release,
    setPage: (p: string | null) => {
      if (p !== page) epoch += 1;
      page = p;
    },
    setPending: (p: Annotation[]) => {
      pending = p;
    },
    hold: () => {
      let open!: () => void;
      gate = new Promise<void>((res) => (open = res));
      return () => {
        gate = null;
        open();
      };
    },
    armed: () => timers.size > 0,
    run: () => {
      const due = [...timers.values()];
      timers.clear();
      for (const fn of due) fn();
    },
  };
}

describe("page shots", () => {
  test("a note on the shown page schedules one capture and keeps its picture", async () => {
    const r = rig();
    r.setPending([note("n1", "a")]);
    r.shots.touch();
    expect(r.armed()).toBe(true);
    expect(r.shots.get("a")).toBeNull();
    r.run();
    await r.shots.settled();
    expect(r.takes).toEqual([["n1"]]);
    const shot = r.shots.get("a") as PageShot;
    expect(shot.page).toBe("a");
    expect(shot.spots.n1).toEqual({ x: 1, y: 2 });
    expect(shot.letters).toEqual({ n1: "L0" });
    expect(shot.at).toBe(42);
  });

  test("quick changes are one capture: each touch restarts the wait", async () => {
    const r = rig();
    r.setPending([note("n1", "a")]);
    r.shots.touch();
    expect(r.timerIds()).toEqual([1]);
    r.setPending([note("n1", "a"), note("n2", "a")]);
    r.shots.touch();
    // The second touch CANCELS the first wait and starts one of its own: a
    // timer not restarted would still be 1, one started beside it 1 and 2.
    expect(r.cleared).toEqual([1]);
    expect(r.timerIds()).toEqual([2]);
    r.run();
    await r.shots.settled();
    expect(r.takes).toEqual([["n1", "n2"]]);
  });

  test("only the shown page's notes are placed, and other pages are not photographed", async () => {
    const r = rig();
    r.setPending([note("n1", "a"), note("n2", "b")]);
    r.shots.touch();
    r.run();
    await r.shots.settled();
    expect(r.takes).toEqual([["n1"]]);
    expect(r.shots.get("b")).toBeNull();
  });

  test("no page on screen, or no note of it: nothing is scheduled", () => {
    const r = rig();
    r.setPending([note("n2", "b")]);
    r.shots.touch();
    expect(r.armed()).toBe(false);
    r.setPage(null);
    r.setPending([note("n1", "a")]);
    r.shots.touch();
    expect(r.armed()).toBe(false);
  });

  test("a note with no page (a chat with its own pane) never schedules", () => {
    const r = rig();
    r.setPending([note("n1")]);
    r.shots.touch();
    expect(r.armed()).toBe(false);
  });

  test("a capture that straddled a tab switch is thrown away", async () => {
    const r = rig();
    r.setPending([note("n1", "a")]);
    const open = r.hold();
    r.shots.touch();
    r.run();
    r.setPage("b");
    open();
    await r.shots.settled();
    expect(r.shots.get("a")).toBeNull();
    expect(r.shots.get("b")).toBeNull();
  });

  test("…and so is one during which the reader went away and came back (A → B → A)", async () => {
    const r = rig();
    r.setPending([note("n1", "a")]);
    const open = r.hold();
    r.shots.touch();
    r.run();
    r.setPage("b");
    r.setPage("a");
    open();
    // `settled` resolves at the end of the capture's own handler.
    await r.shots.settled();
    expect(r.shots.get("a")).toBeNull();
    // The next capture, with the page left alone, is kept.
    r.shots.touch();
    r.run();
    await r.shots.settled();
    expect(r.shots.get("a")).not.toBeNull();
  });

  test("a change during a capture is taken by the next one", async () => {
    const r = rig();
    r.setPending([note("n1", "a")]);
    const open = r.hold();
    r.shots.touch();
    r.run();
    r.setPending([note("n1", "a"), note("n2", "a")]);
    r.shots.touch();
    r.run(); // fires while the first is running: remembered, not overlapped
    expect(r.takes.length).toBe(1);
    open();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(r.armed()).toBe(true);
    r.run();
    await r.shots.settled();
    expect(r.takes).toEqual([["n1"], ["n1", "n2"]]);
    expect(Object.keys((r.shots.get("a") as PageShot).spots)).toEqual(["n1", "n2"]);
  });

  test("a send's capture in flight makes this one wait", async () => {
    let busy = true;
    const r = rig({ busy: () => busy });
    r.setPending([note("n1", "a")]);
    r.shots.touch();
    r.run();
    expect(r.takes.length).toBe(0);
    expect(r.armed()).toBe(true);
    busy = false;
    r.run();
    await r.shots.settled();
    expect(r.takes.length).toBe(1);
  });

  test("a page with no unsent note left lets its picture go", async () => {
    const r = rig();
    r.setPending([note("n1", "a")]);
    r.shots.touch();
    r.run();
    await r.shots.settled();
    expect(r.shots.get("a")).not.toBeNull();
    r.setPage("b");
    r.setPending([]);
    r.shots.touch();
    expect(r.shots.get("a")).toBeNull();
  });

  test("a picture is kept while a taken note may still come back (`held`)", async () => {
    let page: string | null = "a";
    let pending: Annotation[] = [note("n1", "a")];
    let held: Annotation[] = pending;
    let timer: (() => void) | null = null;
    const shots = createPageShots({
      page: () => page,
      pending: () => pending,
      held: () => held,
      letter: () => "A",
      take: async (notes) => ({
        pane: bitmap(),
        via: "native",
        caveats: [],
        spots: Object.fromEntries(notes.map((n) => [n.id, { x: 1, y: 1 }])),
      }),
      setTimer: (fn) => {
        timer = fn;
        return 1;
      },
      clearTimer: () => {
        timer = null;
      },
    });
    shots.touch();
    (timer as (() => void) | null)?.();
    await shots.settled();
    expect(shots.get("a")).not.toBeNull();
    // A send took the note: no longer pending, still in the list.
    page = "b";
    pending = [];
    shots.touch();
    expect(shots.get("a")).not.toBeNull();
    // Its run ended cleanly and the note left the list.
    held = [];
    shots.touch();
    expect(shots.get("a")).toBeNull();
  });

  test("a kept picture survives its page leaving the screen", async () => {
    const r = rig();
    r.setPending([note("n1", "a")]);
    r.shots.touch();
    r.run();
    await r.shots.settled();
    r.setPage("b");
    r.setPending([note("n1", "a"), note("n2", "b")]);
    r.shots.touch();
    r.run();
    await r.shots.settled();
    expect(r.shots.get("a")).not.toBeNull();
    expect(r.shots.get("b")).not.toBeNull();
  });

  test("dispose drops everything and a late capture is not kept", async () => {
    const r = rig();
    r.setPending([note("n1", "a")]);
    const open = r.hold();
    r.shots.touch();
    r.run();
    r.shots.dispose();
    open();
    // The late capture's own handler let its bitmap go: it has run.
    await r.release;
    expect(r.shots.get("a")).toBeNull();
    r.shots.touch();
    expect(r.armed()).toBe(false);
  });

  test("`settled()` asked after a dispose, with a capture still out, answers once that capture ends", async () => {
    const r = rig();
    r.setPending([note("n1", "a")]);
    const open = r.hold();
    r.shots.touch();
    r.run();
    r.shots.dispose();
    let done = false;
    const waiting = r.shots.settled().then(() => (done = true));
    open();
    await r.release;
    await waiting;
    expect(done).toBe(true);
  });

  test("a picture a send is encoding is not freed by a newer capture, a prune or dispose", async () => {
    const r = rig();
    const size = (s: PageShot) => (s.pane.canvas as unknown as { width: number }).width;
    r.setPending([note("n1", "a")]);
    r.shots.touch();
    r.run();
    await r.shots.settled();
    const lease = r.shots.lease("a");
    expect(lease).not.toBeNull();
    const old = lease!.shot;
    // A newer capture of the same page lands while the send encodes.
    r.setPending([note("n1", "a"), note("n2", "a")]);
    r.shots.touch();
    r.run();
    await r.shots.settled();
    expect(r.shots.get("a")).not.toBe(old);
    expect(size(old)).toBe(10);
    // The send is done with it: now it goes.
    lease!.done();
    expect(size(old)).toBe(0);
    lease!.done(); // a second done is nothing
    // A prune and a dispose with a lease out: the reference goes, the bitmap waits.
    const second = r.shots.lease("a")!;
    r.setPending([]);
    r.shots.touch();
    expect(r.shots.get("a")).toBeNull();
    expect(size(second.shot)).toBe(10);
    r.shots.dispose();
    expect(size(second.shot)).toBe(10);
    second.done();
    expect(size(second.shot)).toBe(0);
    expect(r.shots.lease("zzz")).toBeNull();
  });

  test("a replaced picture with no lease out is freed at once, as before", async () => {
    const r = rig();
    r.setPending([note("n1", "a")]);
    r.shots.touch();
    r.run();
    await r.shots.settled();
    const first = r.shots.get("a")!;
    r.shots.touch();
    r.run();
    await r.shots.settled();
    expect((first.pane.canvas as unknown as { width: number }).width).toBe(0);
  });
});

describe("staleLettersNote", () => {
  const shot = (letters: Record<string, string>): PageShot => ({
    page: "a",
    pane: bitmap(),
    via: "native",
    caveats: [],
    spots: {},
    letters,
    at: 0,
  });

  test("says nothing when every pin letter still matches", () => {
    expect(staleLettersNote(shot({ n1: "A" }), [note("n1", "a", "A")])).toBe("");
  });

  test("says so when a letter moved since the picture", () => {
    expect(staleLettersNote(shot({ n1: "B" }), [note("n1", "a", "A")])).toContain("earlier lettering");
  });

  test("a note the picture never had a pin for is not a moved letter", () => {
    expect(staleLettersNote(shot({}), [note("n9", "a", "C")])).toBe("");
  });
});
