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

function bitmap(): PageShotTaken["pane"] {
  return {
    canvas: { width: 10, height: 10 } as unknown as CanvasImageSource,
    width: 10,
    height: 10,
    blanks: [],
    styled: 0,
    incomplete: false,
    imagesMissing: 0,
  };
}

/** A hand-cranked clock: `run()` fires the one timer that is set. */
function rig(opts: { busy?: () => boolean } = {}) {
  let page: string | null = "a";
  let pending: Annotation[] = [];
  let timer: (() => void) | null = null;
  const takes: string[][] = [];
  let gate: Promise<void> | null = null;
  const shots = createPageShots({
    page: () => page,
    pending: () => pending,
    letter: (n) => "L" + pending.indexOf(n),
    take: async (notes) => {
      takes.push(notes.map((n) => n.id));
      if (gate) await gate;
      const spots: PageShotTaken["spots"] = {};
      for (const n of notes) spots[n.id] = { x: 1, y: 2 };
      return { pane: bitmap(), via: "native", caveats: [], spots };
    },
    ...(opts.busy ? { busy: opts.busy } : {}),
    setTimer: (fn) => {
      timer = fn;
      return 1;
    },
    clearTimer: () => {
      timer = null;
    },
    now: () => 42,
  });
  return {
    shots,
    takes,
    setPage: (p: string | null) => {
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
    armed: () => timer !== null,
    run: () => {
      const fn = timer;
      timer = null;
      fn?.();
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
    r.setPending([note("n1", "a"), note("n2", "a")]);
    r.shots.touch();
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
    await Promise.resolve();
    await Promise.resolve();
    expect(r.shots.get("a")).toBeNull();
    r.shots.touch();
    expect(r.armed()).toBe(false);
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
