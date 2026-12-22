import { expect, test } from "bun:test";
import { askTitle, isExternalLink, navKey, pagePoint, readFrame } from "./chrome-stream-lib";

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
