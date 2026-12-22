// The bar's site permissions control (D1788): which kinds it lists, and the
// strip's caption for a tab using a device.
import { describe, expect, test } from "bun:test";
import { shownKinds } from "./SitePermissions";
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
