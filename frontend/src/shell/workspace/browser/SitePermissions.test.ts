// The bar's site permissions control (D1788): which kinds it lists, and the
// strip's caption for a tab using a device.
import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { InUseMark, shownKinds } from "./SitePermissions";
import { tabHint } from "../TabStrip";

describe("site permissions popover (D1788)", () => {
  test("camera and microphone always, the others once answered", () => {
    expect(shownKinds(null)).toEqual(["camera", "microphone"]);
    expect(shownKinds({ camera: "ask", microphone: "ask", geolocation: "block", clipboard: "ask" })).toEqual(["camera", "microphone", "geolocation"]);
  });

  test("a tab using a device says so in its caption", () => {
    expect(tabHint({ label: "Meet", camera: true, microphone: true }, " — ")).toBe("Meet — Using your camera and microphone");
    expect(tabHint({ label: "Meet", microphone: true, sharing: true }, ", ")).toBe("Meet, Sharing your screen, Using your microphone");
    expect(tabHint({ label: "Meet" }, ", ")).toBe("Meet");
  });
});

describe("the in-use mark alone, on a host that keeps no permissions (D1810)", () => {
  const draw = (capture: { camera: boolean; microphone: boolean } | null) => renderToStaticMarkup(createElement(InUseMark, { capture }));
  test("the strip's words, and nothing to press", () => {
    const html = draw({ camera: true, microphone: true });
    expect(html).toContain('aria-label="Using your camera and microphone"');
    expect(html).not.toContain("<button");
  });
  test("nothing in use: nothing drawn", () => {
    expect(draw(null)).toBe("");
    expect(draw({ camera: false, microphone: false })).toBe("");
  });
});
