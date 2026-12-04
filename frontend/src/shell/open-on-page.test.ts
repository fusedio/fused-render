// opensOnThisPage (open-on-page.ts): the favourite card's Open wears ↗ only
// for a door that leaves the page on screen.
import { describe, expect, it } from "bun:test";
import { opensOnThisPage } from "./open-on-page";

describe("opensOnThisPage: the favourite card's Open wears ↗ only for a door out", () => {
  it("the same page: a canvas's chat on that canvas, a file's chat on that file", () => {
    expect(opensOnThisPage("/canvases/unstable/x?session_id=s", "/canvases/unstable/x")).toBe(true);
    expect(opensOnThisPage("/explorer/view/Users/me/a.py?_side=claude&session_id=s", "/explorer/view/Users/me/a.py")).toBe(true);
  });

  it("elsewhere: another canvas, another file, another app, the Tasks page", () => {
    expect(opensOnThisPage("/canvases/unstable/x?session_id=s", "/canvases/unstable/y")).toBe(false);
    expect(opensOnThisPage("/explorer/view/Users/me/a.py?session_id=s", "/explorer/view/Users/me/b.py")).toBe(false);
    expect(opensOnThisPage("/explorer/view/Users/me/Fused/app/demo2?session_id=s", "/apps/Users/me/Fused/app/demo")).toBe(false);
    expect(opensOnThisPage("/canvases/unstable/x?session_id=s", "/tasks")).toBe(false);
  });
});

describe("opensOnThisPage on an app page: the app's own chats stay", () => {
  const PAGE = "/apps/Users/me/Fused/app/demo";
  const VIEW = "/explorer/view/Users/me/Fused/app/demo";
  it("a chat on the app folder, its entry page or a file under it, with a session", () => {
    expect(opensOnThisPage(VIEW + "?_side=claude&session_id=s1", PAGE)).toBe(true);
    expect(opensOnThisPage(VIEW + "/index.html?_side=claude&session_id=s1&backend=b", PAGE)).toBe(true);
    expect(opensOnThisPage("/explorer/embed/Users/me/Fused/app/demo/src/x.py?session_id=s2", PAGE)).toBe(true);
    // A queued entry with no session yet is a door too.
    expect(opensOnThisPage(VIEW + "?_side=claude&queued=q9", PAGE)).toBe(true);
  });

  it("encoded segments in the folder's name", () => {
    expect(
      opensOnThisPage(
        "/explorer/view/Users/me/Fused/app/a%20b%20100%25/index.html?session_id=s",
        "/apps/Users/me/Fused/app/a%20b%20100%25",
      ),
    ).toBe(true);
  });

  it("a Windows drive path keeps no leading slash", () => {
    expect(opensOnThisPage("/explorer/view/C:/Users/me/app?session_id=s", "/apps/C:/Users/me/app")).toBe(true);
  });

  it("not this app's: a sibling folder, a draft's Tasks page, no session, a bad escape, a canvas", () => {
    expect(opensOnThisPage("/explorer/view/Users/me/Fused/app/demo2?session_id=s", PAGE)).toBe(false);
    expect(opensOnThisPage("/tasks?draft=abc", PAGE)).toBe(false);
    expect(opensOnThisPage(VIEW + "?_side=claude", PAGE)).toBe(false);
    expect(opensOnThisPage("/explorer/view/Users/me/%E0%A4%A?session_id=s", PAGE)).toBe(false);
    expect(opensOnThisPage("/canvases/unstable/x?session_id=s", PAGE)).toBe(false);
  });
});
