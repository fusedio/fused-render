// The caption's rules that need no document: which part of a box a hint
// belongs to (`grabVerdict`), where a hint opening to the right stands
// (`besideRight`), how far from the pointer it stands (`pointerOffset`), and
// that Escape only listens (`onKey`).
import { afterEach, describe, expect, test } from "bun:test";
import { besideRight, grabVerdict, onKey, pointerOffset } from "./hints";
import { LEFT_BAR_GAP, setRailOnLeft } from "./rail-side";

afterEach(() => setRailOnLeft(false));

/** A stand-in element: attributes, a `closest` answering from a selector table,
 *  the nodes it holds (`contains`), and a right edge. */
interface Fake {
  attrs?: Record<string, string>;
  up?: Record<string, Fake | undefined>;
  holds?: Fake[];
  right?: number;
}
const el = (f: Fake = {}): Element & Fake =>
  Object.assign(f, {
    getAttribute: (k: string) => f.attrs?.[k] ?? null,
    closest: (sel: string) => f.up?.[sel] ?? null,
    contains: (o: unknown) => !!f.holds?.includes(o as Fake),
    getBoundingClientRect: () => ({ right: f.right ?? 0 }),
  }) as unknown as Element & Fake;

describe("grabVerdict (D1641: the drag hint is where a press drags)", () => {
  const attrs = { "data-hint-grab": ".head", "data-hint-grab-not": "button, a" };

  test("a box with no grab part is always a hit", () => {
    expect(grabVerdict(el(), el())).toBe("hit");
  });

  test("the head's own row is a hit", () => {
    const head = el();
    const box = el({ attrs, holds: [head] });
    expect(grabVerdict(box, el({ up: { ".head": head } }))).toBe("hit");
  });

  test("a control inside the head is its own verdict, so the walk stops there and not at the row under it", () => {
    const control = el();
    const head = el({ holds: [control] });
    const box = el({ attrs, holds: [head] });
    expect(grabVerdict(box, el({ up: { ".head": head, "button, a": control } }))).toBe("control");
  });

  test("outside the head (the body) is away: the walk goes on", () => {
    const box = el({ attrs });
    expect(grabVerdict(box, el())).toBe("away");
  });
});

describe("pointerOffset (D1659: the drag hint stands nearer the hand)", () => {
  test("a caption stands below and right of the arrow", () => {
    expect(pointerOffset(el())).toEqual([12, 18]);
    expect(pointerOffset(null)).toEqual([12, 18]);
  });

  test("the caption of a part that grabs stands nearer: the hand is drawn around its hotspot", () => {
    const [dx, dy] = pointerOffset(el({ attrs: { "data-hint-grab": ".head" } }));
    expect([dx, dy]).toEqual([8, 12]);
  });
});

describe("besideRight (D1645)", () => {
  const bar = el({ right: 51 });
  const inBar = el({ up: { "#sidebar": bar } });

  test("an item of the left bar stands LEFT_BAR_GAP off the bar's edge, not 8px off its seat", () => {
    setRailOnLeft(true);
    expect(besideRight(inBar, 40)).toBe(51 + LEFT_BAR_GAP);
  });

  test("with the tasks on the right, or outside the bar, 8px off the far edge as before", () => {
    expect(besideRight(inBar, 40)).toBe(48);
    setRailOnLeft(true);
    expect(besideRight(el(), 40)).toBe(48);
  });
});

describe("onKey", () => {
  test("Escape in a frame tells the parent window, once, with the word it listens for", () => {
    const g = globalThis as { window?: unknown };
    const before = g.window;
    const told: string[] = [];
    class Ev {
      constructor(public type: string) {}
    }
    const parent = { Event: Ev, dispatchEvent: (e: Ev) => told.push(e.type) };
    g.window = { parent };
    try {
      onKey({ key: "a" });
      expect(told).toEqual([]);
      onKey({ key: "Escape" });
      expect(told).toEqual(["fused-render:hide-hint"]);
    } finally {
      g.window = before;
    }
  });

  test("Escape neither stops nor prevents the event, so a menu still gets it", () => {
    const refuse = () => {
      throw new Error("touched");
    };
    expect(() => onKey({ key: "Escape", preventDefault: refuse, stopPropagation: refuse } as unknown as KeyboardEvent)).not.toThrow();
  });
});
