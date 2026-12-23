import { expect, test } from "bun:test";
import { answersAsk, ASK_GUARD_MS, askTitle, boxInSlot, copiedOf, cursorOf, hitOf, isExternalLink, MAX_OPTIONS, navKey, pagePoint, pointedOf, readFrame, MAX_COPY, selectionOf } from "./chrome-stream-lib";

const frame = (head: string, body: number[]): ArrayBuffer => {
  const h = new TextEncoder().encode(head);
  const out = new Uint8Array(2 + h.length + body.length);
  new DataView(out.buffer).setUint16(0, h.length);
  out.set(h, 2);
  out.set(body, 2 + h.length);
  return out.buffer;
};

test("a frame is its head and its picture; anything else is nothing", () => {
  const got = readFrame(frame('{"w":800,"h":600,"z":1,"s":7}', [255, 216]));
  expect(got?.head).toEqual({ w: 800, h: 600, z: 1, s: 7 });
  expect(Array.from(got!.jpeg)).toEqual([255, 216]);
  expect(readFrame(new ArrayBuffer(1))).toBeNull();
  expect(readFrame(frame("{", []))).toBeNull();
  expect(readFrame(frame('{"w":0,"h":0,"z":1,"s":1}', []))).toBeNull();
});

test("a point of the slot is a point of the page, zoom undone", () => {
  const head = { w: 400, h: 300, z: 2, s: 1 };
  expect(pagePoint(200, 100, head)).toEqual({ x: 100, y: 50 });
  expect(pagePoint(801, 10, head)).toBeNull();
  expect(pagePoint(-1, 10, head)).toBeNull();
  expect(pagePoint(1, 1, null)).toBeNull();
});

test("a browser window's own keys move the page, per platform", () => {
  const k = (key: string, m: Partial<Record<"metaKey" | "ctrlKey" | "altKey" | "shiftKey", boolean>> = {}) => ({ key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...m });
  expect(navKey(k("r", { metaKey: true }), true)).toBe("reload");
  expect(navKey(k("r", { ctrlKey: true }), false)).toBe("reload");
  expect(navKey(k("F5"), false)).toBe("reload");
  expect(navKey(k("[", { metaKey: true }), true)).toBe("back");
  expect(navKey(k("ArrowRight", { altKey: true }), false)).toBe("forward");
  expect(navKey(k("ArrowLeft", { altKey: true }), true)).toBeNull();
  expect(navKey(k("r"), true)).toBeNull();
});

test("a dialog names the site that asks", () => {
  expect(askTitle({ key: "dialog", kind: "alert", host: "example.com" })).toBe("example.com says");
  expect(askTitle({ key: "dialog", kind: "confirm" })).toBe("This page says");
});

test("only another app's link leaves the shell's document", () => {
  expect(isExternalLink("mailto:a@example.com")).toBe(true);
  for (const bad of ["javascript:alert(1)", " JaVaScRiPt:alert(1)", "data:text/html,x", "https://example.com/", "file:///etc/hosts", "nonsense", undefined]) expect(isExternalLink(bad)).toBe(false);
});

test("a cursor is one keyword, never an address this document would fetch", () => {
  expect(cursorOf("pointer")).toBe("pointer");
  expect(cursorOf("ew-resize")).toBe("ew-resize");
  for (const bad of ["url(http://127.0.0.1:1777/api/x), auto", "URL(x)", "", "a b", 7, null]) expect(cursorOf(bad)).toBeNull();
});

const SLOT = { width: 800, height: 600 };

test("a page's box stays inside its slot", () => {
  expect(boxInSlot([10, 20, 100, 30], 2, SLOT)).toEqual({ left: 20, top: 40, width: 200, height: 60 });
  expect(boxInSlot([-50, -80, 5000, 5000], 1, SLOT)).toEqual({ left: 0, top: 0, width: 800, height: 600 });
  for (const bad of [[-500, 0, 100, 10], [0, 700, 10, 10], [0, 0, NaN, 1], [1, 2, 3], "x", null]) expect(boxInSlot(bad, 1, SLOT)).toBeNull();
});

test("only a picker's own types are laid over the page, and a select is cut to size", () => {
  const r = [0, 0, 100, 20];
  expect(hitOf({ kind: "picker", type: "date", value: "2026-01-01", r }, 1, SLOT)?.kind).toBe("picker");
  for (const type of ["password", "text", "file", "email", "DATE", undefined]) expect(hitOf({ kind: "picker", type, value: "", r }, 1, SLOT)).toBeNull();
  const hit = hitOf({ kind: "select", opts: Array.from({ length: 5000 }, () => ({ t: "x".repeat(5000), v: "v", s: 1, d: "no" })), r }, 1, SLOT);
  expect(hit?.kind === "select" && [hit.opts.length, hit.opts[0].t.length, hit.opts[0].s, hit.opts[0].d]).toEqual([MAX_OPTIONS, 200, false, false]);
  expect(hitOf({ kind: "select", opts: [null], r }, 1, SLOT)).not.toBeNull();
  expect(hitOf({ kind: "menu", opts: [], r }, 1, SLOT)).toBeNull();
});

test("a link and a copy are taken only in the shape they should have", () => {
  expect(pointedOf({ href: "javascript:alert(1)", sel: 5, edit: "yes" })).toEqual({ href: null, sel: "", edit: false, long: false });
  expect(pointedOf({ href: "https://example.com/", sel: "a", edit: true })).toEqual({ href: "https://example.com/", sel: "a", edit: true, long: false });
  expect(copiedOf({ n: 2, text: "hi" })).toEqual({ n: 2, text: "hi", long: false });
  expect(copiedOf({ n: "2", text: "hi" })).toBeNull();
});

test("a press begun before a permission question has stood a while does not answer it", () => {
  expect(answersAsk(0, 5000)).toBe(false); // not painted yet
  expect(answersAsk(1000, 990)).toBe(false); // already down when it came
  expect(answersAsk(1000, 1000 + ASK_GUARD_MS - 1)).toBe(false); // the second of a double click
  expect(answersAsk(1000, 1000 + ASK_GUARD_MS)).toBe(true);
});

test("a selection is known whole, too long, or not known", () => {
  expect(selectionOf({ long: false, t: "漢字" })).toEqual({ long: false, t: "漢字" });
  expect(selectionOf({ long: true, t: "" })?.long).toBe(true);
  expect(selectionOf({ long: false, t: "x".repeat(MAX_COPY + 1) })?.long).toBe(true);
  for (const lost of [null, undefined, "text", { long: false }]) expect(selectionOf(lost)).toBeNull();
});

test("a right-click's selection too long to copy is said to be, never cut short", () => {
  expect(pointedOf({ href: null, sel: "", edit: false, long: true })).toEqual({ href: null, sel: "", edit: false, long: true });
});
