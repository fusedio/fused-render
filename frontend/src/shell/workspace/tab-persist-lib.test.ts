// SPEC §56 WS-58…WS-61 (D1593): the shared pins, a tab's drag and a closed
// tab's reopen — the pure halves (workspace-lib).
import { describe, expect, test } from "bun:test";
import { isReopenChord } from "@platform/lib/workspace-bridge";
import {
  applyPinOp,
  DRAG_SLOP,
  keepLiveOrder,
  pinSpelling,
  pressMove,
  buildHostUrl,
  clampReorder,
  cleanPins,
  dragShift,
  dragPlace,
  isPinnableUrl,
  MAX_SHARED_PINS,
  mergePins,
  moveItem,
  parseHostUrl,
  planReopen,
  reconcilePins,
  survivorNear,
  type PinTab,
} from "./workspace-lib";

const tab = (id: string, url: string, pinned = false): PinTab => ({ id, url, pinned });

describe("the shared pin list", () => {
  test("only plain same-origin paths, never Home", () => {
    expect(isPinnableUrl("/tasks")).toBe(true);
    expect(isPinnableUrl("/apps/x?y=1")).toBe(true);
    for (const bad of ["/home", "/", "/home?x=1", "//evil.example/x", "https://evil.example/", "/\\evil", "/a\nb", "", 3, null])
      expect(isPinnableUrl(bad)).toBe(false);
  });
  test("cleaned: one per page, in order, capped, hash dropped", () => {
    expect(cleanPins(["/a", "/b#x", "/a", "//evil", "/home", "/explorer/view/u/f.csv?_mode=git", "/explorer/view/u/f.csv"])).toEqual([
      "/a",
      "/b",
      "/explorer/view/u/f.csv?_mode=git",
    ]);
    const many = Array.from({ length: MAX_SHARED_PINS + 7 }, (_, i) => `/p${i}`);
    expect(cleanPins(many)).toHaveLength(MAX_SHARED_PINS);
  });
  test("a URL's own pins join the shared list at its end, the shared order kept", () => {
    expect(mergePins(["/b", "/c"], ["/a", "/b"])).toEqual(["/b", "/c", "/a"]);
    expect(mergePins([], ["/a"])).toEqual(["/a"]);
    expect(mergePins(["/a"], [])).toEqual(["/a"]);
  });
  test("a migrated URL's pins merge the same whatever port it was saved on (paths only)", () => {
    const parsed = parseHostUrl("/tasks?_tabs=%2Fhome,%2Fapps%2Fx,.,%2Fexplorer%2Fview%2Fu&_pinned=3");
    const urlPins = parsed.tabs.slice(1, parsed.pinned);
    expect(urlPins).toEqual(["/apps/x", "/tasks"]);
    expect(mergePins(["/tasks"], urlPins)).toEqual(["/tasks", "/apps/x"]);
  });
});

describe("a strip brought to the shared pins", () => {
  test("its own pins in the shared order, new tabs for pins it lacks", () => {
    const r = reconcilePins([tab("a", "/a", true), tab("b", "/b", true), tab("n", "/n")], ["/b", "/c", "/a"]);
    expect(r.pins).toEqual([{ id: "b" }, { url: "/c" }, { id: "a" }]);
    expect(r.normals).toEqual(["n"]);
    expect(r.orphans).toEqual([]);
  });
  test("a pin another window unpinned or closed is an orphan here", () => {
    const r = reconcilePins([tab("a", "/a", true), tab("b", "/b", true), tab("n", "/n")], ["/b"]);
    expect(r.pins).toEqual([{ id: "b" }]);
    expect(r.orphans).toEqual(["a"]);
    expect(r.normals).toEqual(["n"]);
  });
  test("a pin switched to another mode in place is still that pin", () => {
    const r = reconcilePins([tab("g", "/explorer/view/u/f.csv?_mode=git", true)], ["/explorer/view/u/f.csv"]);
    expect(r.pins).toEqual([{ id: "g" }]);
    expect(r.orphans).toEqual([]);
  });
  test("the window's own tab on a pinned page becomes the pin — never a second tab", () => {
    const r = reconcilePins([tab("t", "/tasks?peek=k"), tab("n", "/n")], ["/tasks"]);
    expect(r.pins).toEqual([{ id: "t" }]);
    expect(r.normals).toEqual(["n"]);
    // An exact address for a page that is no one-tab page.
    const r2 = reconcilePins([tab("x", "/render?path=/a.html")], ["/render?path=/a.html"]);
    expect(r2.pins).toEqual([{ id: "x" }]);
  });
  test("two windows pinning at once leave no duplicate", () => {
    const r = reconcilePins([tab("a", "/a", true)], cleanPins(["/a", "/a", "/b"]));
    expect(r.pins).toEqual([{ id: "a" }, { url: "/b" }]);
  });
  test("the shown pin closed elsewhere: its right neighbour, else its left", () => {
    const order = ["home", "a", "b", "c"];
    expect(survivorNear(order, 1, (id) => id !== "a")).toBe("b");
    expect(survivorNear(order, 3, (id) => id !== "c")).toBe("b");
    expect(survivorNear(order, 2, (id) => id === "home")).toBe("home");
    expect(survivorNear(["a"], 0, () => false)).toBeNull();
  });
  test("the URL still says the pins (`_pinned`), so it stays self-describing", () => {
    const url = buildHostUrl(["/home", "/a", "/b", "/n"], 3, null, 3);
    expect(url).toContain("_pinned=3");
    expect(parseHostUrl(url).pinned).toBe(3);
  });
});

describe("dragging a tab", () => {
  // Home, two pins, three of the window's own: 6 tabs, 3 pinned.
  test("Home never moves and nothing lands before it", () => {
    expect(clampReorder(6, 3, 0, 4)).toBe(0);
    expect(clampReorder(6, 3, 2, 0)).toBe(1);
    expect(clampReorder(6, 3, 4, 0)).toBe(3);
  });
  test("pins among pins, the others among the others: the boundary clamps", () => {
    expect(clampReorder(6, 3, 1, 2)).toBe(2);
    expect(clampReorder(6, 3, 1, 5)).toBe(2);
    expect(clampReorder(6, 3, 5, 1)).toBe(3);
    expect(clampReorder(6, 3, 3, 5)).toBe(5);
    // No pins but Home: the others' group starts at 1.
    expect(clampReorder(4, 1, 3, 0)).toBe(1);
  });
  test("moveItem moves one item, the rest keep their order", () => {
    expect(moveItem(["h", "a", "b", "c"], 1, 3)).toEqual(["h", "b", "c", "a"]);
    expect(moveItem(["h", "a", "b", "c"], 3, 1)).toEqual(["h", "c", "a", "b"]);
    expect(moveItem(["h", "a"], 1, 1)).toEqual(["h", "a"]);
    expect(moveItem(["h", "a"], 1, 5)).toEqual(["h", "a"]);
  });
  // Four tabs 100px wide, 2px apart: 0..100, 102..202, 204..304, 306..406.
  const even = [0, 102, 204, 306].map((left) => ({ left, width: 100 }));
  test("the pointer 1:1, kept within the group", () => {
    expect(dragPlace(even, 1, 30).dx).toBe(30);
    expect(dragPlace(even, 1, -30).dx).toBe(-30);
    expect(dragPlace(even, 1, 900).dx).toBe(204);
    expect(dragPlace(even, 1, -900).dx).toBe(-102);
    // …and within the strip shown, when it clips its last tabs.
    expect(dragPlace(even, 1, 900, 350).dx).toBe(148);
  });
  test("a neighbour gives way once the leading edge passes its middle", () => {
    // Right edge 202 + dx against 2's middle, 254.
    expect(dragPlace(even, 1, 51).to).toBe(1);
    expect(dragPlace(even, 1, 52).to).toBe(2);
    // …and 3's middle, 356.
    expect(dragPlace(even, 1, 153).to).toBe(2);
    expect(dragPlace(even, 1, 154).to).toBe(3);
    // Left edge 204 + dx against 1's middle, 152, then 0's, 50.
    expect(dragPlace(even, 2, -51).to).toBe(2);
    expect(dragPlace(even, 2, -52).to).toBe(1);
    expect(dragPlace(even, 2, -154).to).toBe(0);
    // Back where it started: its own slot.
    expect(dragPlace(even, 2, 0).to).toBe(2);
  });
  test("pins (36px, 2px apart) swap at half a pin, both ways", () => {
    const pins = [122, 160, 198, 236, 274].map((left) => ({ left, width: 36 }));
    expect(dragPlace(pins, 0, 19).to).toBe(0);
    expect(dragPlace(pins, 0, 20).to).toBe(1);
    expect(dragPlace(pins, 4, -20).to).toBe(3);
    // Two pins: half way over the other is the swap.
    expect(dragPlace(pins.slice(0, 2), 0, 20)).toEqual({ dx: 20, to: 1 });
    expect(dragPlace(pins.slice(0, 2), 1, -20)).toEqual({ dx: -20, to: 0 });
  });
  test("a tab the strip clips still reaches the end slot; held still it stays", () => {
    const pins = [122, 160, 198, 236, 274].map((left) => ({ left, width: 36 }));
    // The third pin (198..234) shown only to 218: no travel left, yet a
    // rightward pull is against the end.
    expect(dragPlace(pins, 2, 190, 218)).toEqual({ dx: 0, to: 4 });
    expect(dragPlace(pins, 2, 0, 218)).toEqual({ dx: 0, to: 2 });
    expect(dragPlace(pins, 2, -20, 218).to).toBe(1);
  });
  test("a scrolled run: the tab stops at the run's shown left edge, and a pull there takes the first slot", () => {
    // The run shows from 150: tab 0 (0..100) and half of 1 are scrolled out.
    expect(dragPlace(even, 2, -900, Infinity, 150)).toEqual({ dx: -54, to: 0 });
    expect(dragPlace(even, 2, -30, Infinity, 150)).toEqual({ dx: -30, to: 2 });
    // A tab already partly past the edge has no leftward travel.
    expect(dragPlace(even, 1, -10, Infinity, 150)).toEqual({ dx: 0, to: 0 });
  });
  test("the others slide one step toward the hole, only between", () => {
    // Dragged right from 1 to 3: 2 and 3 slide left.
    expect([0, 2, 3].map((i) => dragShift(i, 1, 3, 100))).toEqual([0, -100, -100]);
    // Dragged left from 3 to 1: 1 and 2 slide right.
    expect([0, 1, 2].map((i) => dragShift(i, 3, 1, 100))).toEqual([0, 100, 100]);
    expect(dragShift(2, 2, 2, 100)).toBe(0);
  });
});

describe("reopening a closed tab", () => {
  const strip = ["/home", "/p1", "/p2", "/a", "/tasks"];
  test("back at its old index among the window's own tabs, clamped", () => {
    expect(planReopen(strip, 3, { url: "/b", index: 4, pinned: false })).toEqual({ kind: "insert", at: 4, pinned: false });
    expect(planReopen(strip, 3, { url: "/b", index: 1, pinned: false })).toEqual({ kind: "insert", at: 3, pinned: false });
    expect(planReopen(strip, 3, { url: "/b", index: 99, pinned: false })).toEqual({ kind: "insert", at: 5, pinned: false });
  });
  test("a pin comes back a pin, among the pins", () => {
    expect(planReopen(strip, 3, { url: "/p0", index: 1, pinned: true })).toEqual({ kind: "insert", at: 1, pinned: true });
    expect(planReopen(strip, 3, { url: "/p0", index: 7, pinned: true })).toEqual({ kind: "insert", at: 3, pinned: true });
  });
  test("a page already open is shown, never opened twice", () => {
    expect(planReopen(strip, 3, { url: "/a", index: 2, pinned: false })).toEqual({ kind: "activate", index: 3 });
    // The Tasks page is one tab whatever its address says.
    expect(planReopen(strip, 3, { url: "/tasks?peek=x", index: 2, pinned: false })).toEqual({ kind: "activate", index: 4 });
    // A pin still standing (another window reopened it first).
    expect(planReopen(strip, 3, { url: "/p2", index: 1, pinned: true })).toEqual({ kind: "activate", index: 2 });
    // A closed pin whose page is open as a normal tab: that tab is pinned.
    expect(planReopen(strip, 3, { url: "/a", index: 1, pinned: true })).toEqual({ kind: "promote", index: 3, at: 1 });
    expect(planReopen(strip, 3, { url: "/home", index: 1, pinned: false })).toEqual({ kind: "activate", index: 0 });
  });
});

describe("the reopen key", () => {
  const press = (over: Partial<{ code: string; altKey: boolean; shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }>) => ({
    code: "KeyT",
    altKey: false,
    shiftKey: true,
    metaKey: true,
    ctrlKey: false,
    ...over,
  });
  test("⌘⇧T by its physical key (Chrome's key, D1720)", () => {
    expect(isReopenChord(press({}))).toBe(true);
  });
  test("not ⌥⇧T (Window → Tasks), not ⌘T (new tab), not another key", () => {
    expect(isReopenChord(press({ metaKey: false, altKey: true }))).toBe(false);
    expect(isReopenChord(press({ altKey: true }))).toBe(false);
    expect(isReopenChord(press({ ctrlKey: true }))).toBe(false);
    expect(isReopenChord(press({ shiftKey: false }))).toBe(false);
    expect(isReopenChord(press({ metaKey: false }))).toBe(false);
    expect(isReopenChord(press({ code: "KeyR" }))).toBe(false);
  });
});

describe("a press on a tab (the gesture)", () => {
  const press = { pointerId: 1, startX: 100, moved: false };
  test("a click until it travels the slop, then a drag", () => {
    expect(pressMove(press, { pointerId: 1, clientX: 100 + DRAG_SLOP - 1, buttons: 1 })).toBe("wait");
    expect(pressMove(press, { pointerId: 1, clientX: 100 + DRAG_SLOP, buttons: 1 })).toBe("lift");
    expect(pressMove({ ...press, moved: true }, { pointerId: 1, clientX: 300, buttons: 1 })).toBe("move");
    expect(pressMove(press, { pointerId: 2, clientX: 300, buttons: 1 })).toBe("ignore");
  });
  test("released where the tab never heard it, a later hover ends it — never lifts", () => {
    // pointerdown on the tab, pointerup over a frame: the tab hears nothing.
    // The next move over the strip has no button down.
    expect(pressMove(press, { pointerId: 1, clientX: 400, buttons: 0 })).toBe("end");
    expect(pressMove({ ...press, moved: true }, { pointerId: 1, clientX: 400, buttons: 0 })).toBe("end");
  });
  test("held against its group's end, the tab takes that end — whatever the widths", () => {
    // A 242px tab between a 71px and 72px + 97px tab: dragged right it stops
    // with its right edge on the last tab's (dx 173), its centre short of the
    // last tab's middle — the last tab gives way all the same.
    const mixed = [
      { left: 122, width: 71 },
      { left: 195, width: 242 },
      { left: 439, width: 72 },
      { left: 513, width: 97 },
    ];
    expect(dragPlace(mixed, 1, 173)).toEqual({ dx: 173, to: 3 });
    expect(dragPlace(mixed, 1, 2000)).toEqual({ dx: 173, to: 3 });
    expect(dragPlace(mixed, 1, -73)).toEqual({ dx: -73, to: 0 });
    // A narrow tab past a wide last one, and the strip's own end clipping
    // the last tab: still the last slot.
    expect(dragPlace(mixed, 0, 2000)).toEqual({ dx: 610 - 193, to: 3 });
    expect(dragPlace(mixed, 0, 2000, 560).to).toBe(3);
    // Already last: nowhere further to go.
    expect(dragPlace(mixed, 3, 50)).toEqual({ dx: 0, to: 3 });
    // One tab alone never moves.
    expect(dragPlace([{ left: 0, width: 50 }], 0, 80)).toEqual({ dx: 0, to: 0 });
  });
});

describe("Back and Forward never undo a drag", () => {
  test("shared tabs keep the live order, membership follows the entry", () => {
    // Dragged c before a; Back to an entry that still has the old order.
    expect(keepLiveOrder(["h", "c", "a", "b"], ["h", "a", "b", "c"])).toEqual(["h", "c", "a", "b"]);
    // The entry brings back a closed tab x at its seat; d (opened since) goes.
    expect(keepLiveOrder(["h", "b", "a", "d"], ["h", "a", "x", "b"])).toEqual(["h", "b", "x", "a"]);
    expect(keepLiveOrder([], ["h", "a"])).toEqual(["h", "a"]);
  });
});

describe("the shared pins' ops (the server's own, mirrored)", () => {
  test("add, remove, order, merge — exact strings", () => {
    expect(applyPinOp(["/a"], { op: "add", url: "/b", index: 0 })).toEqual(["/b", "/a"]);
    expect(applyPinOp(["/a"], { op: "add", url: "/a", index: 5 })).toEqual(["/a"]);
    expect(applyPinOp(["/a", "/b", "/c"], { op: "remove", urls: ["/b", "/z"] })).toEqual(["/a", "/c"]);
    expect(applyPinOp(["/a", "/b", "/c", "/d"], { op: "order", urls: ["/d", "/b"] })).toEqual(["/a", "/d", "/c", "/b"]);
    expect(applyPinOp(["/a"], { op: "merge", urls: ["/a", "/b"] })).toEqual(["/a", "/b"]);
    expect(applyPinOp(["/a"], { op: "add", url: "/home", index: 0 })).toEqual(["/a"]);
  });
  test("a pin is named in the list's own spelling, whatever mode its tab is in", () => {
    expect(pinSpelling(["/explorer/view/u/f.csv"], "/explorer/view/u/f.csv?_mode=git")).toBe("/explorer/view/u/f.csv");
    expect(pinSpelling(null, "/x")).toBe("/x");
  });
  test("an over-long url is never a pin", () => {
    expect(isPinnableUrl("/" + "a".repeat(9000))).toBe(false);
  });
});
