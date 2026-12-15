// The caption's rules that need no document: which part of a box a hint
// belongs to (`grabVerdict`), where a hint opening to the right stands
// (`besideRight`), how far from the pointer it stands (`pointerOffset`), which
// element of a point's stack captions it (`hintInStack`), and that Escape only
// listens (`onKey`).
import { afterEach, describe, expect, test } from "bun:test";
import { besideRight, grabVerdict, hintInStack, onKey, pointerOffset } from "./hints";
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

describe("hintInStack (D1688: nothing covered captions what covers it)", () => {
  // A stand-in node whose `closest` answers `[data-hint]` with its own hinted
  // element and the stop / box selectors with what it lies in.
  type F = Element & Fake;
  const node = (o: { hint?: F; stop?: boolean; box?: F }): F =>
    el({
      up: {
        "[data-hint]": o.hint,
        ".modal-overlay, [data-hint-stop]": o.stop ? el() : undefined,
        "[data-hint-box]": o.box,
      },
    });
  const hinted = (text: string) => el({ attrs: { "data-hint": text } });

  test("the topmost hinted element captions the point", () => {
    const tab = hinted("Tab title");
    expect(hintInStack([node({}), node({ hint: tab })])).toBe(tab);
  });

  test("a menu over a tab (`data-hint-stop`) ends the walk at its rows", () => {
    const tab = hinted("Tab title");
    expect(hintInStack([node({ stop: true }), node({ hint: tab })])).toBeNull();
  });

  test("a box (`data-hint-box`) still pierces its own layers", () => {
    const title = hinted("A row's title");
    const box = el();
    const link = node({ box });
    const inner = node({ hint: title, box });
    box.holds = [link, inner];
    expect(hintInStack([link, inner])).toBe(title);
  });

  test("…and ends where the walk leaves it: the tab under the panel says nothing", () => {
    const tab = hinted("Tab title");
    const box = el();
    const blank = node({ box });
    box.holds = [blank];
    expect(hintInStack([blank, node({ hint: tab })])).toBeNull();
  });

  test("an empty caption is an opt-out that still decides", () => {
    expect(hintInStack([node({ hint: hinted("") }), node({ hint: hinted("Below") })])).toBeNull();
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
