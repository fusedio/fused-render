// Which link clicks open a tab of the workspace host (SPEC §56 WS-51, D1557):
// `tabPageUrl` (an in-app page a tab may hold) and `newTabClickUrl` (the
// gesture rule the window's one click listener asks).
import { describe, expect, test } from "bun:test";
import { newTabClickUrl, tabPageUrl, type NewTabClick } from "./workspace-lib";

const BASE = "http://127.0.0.1:1777/explorer/view/Users/me";
const HERE = "/explorer/view/Users/me";

describe("tabPageUrl", () => {
  test("an in-app page, as path+query+hash", () => {
    expect(tabPageUrl("/explorer/view/Users/me/a.csv", BASE)).toBe("/explorer/view/Users/me/a.csv");
    expect(tabPageUrl("http://127.0.0.1:1777/tasks?peek=k#x", BASE)).toBe("/tasks?peek=k#x");
    expect(tabPageUrl("/bots/b1", BASE)).toBe("/bots/b1");
    expect(tabPageUrl("/apps/Users/me/app?_tab=files", BASE)).toBe("/apps/Users/me/app?_tab=files");
    expect(tabPageUrl("/canvases/prod/c1", BASE)).toBe("/canvases/prod/c1");
    expect(tabPageUrl("/", BASE)).toBe("/");
    // A runtime page and an embed spelling: pages a tab holds (WS-8).
    expect(tabPageUrl("/render?path=%2Fa%2Findex.html", BASE)).toBe("/render?path=%2Fa%2Findex.html");
    expect(tabPageUrl("/explorer/embed/a/b.html", BASE)).toBe("/explorer/embed/a/b.html");
    // Relative to the document.
    expect(tabPageUrl("a.csv", BASE + "/")).toBe("/explorer/view/Users/me/a.csv");
  });

  test("never a page: raw bytes, the API, the wizard, another origin, a script", () => {
    expect(tabPageUrl("/api/fs/raw?path=%2Fa.png", BASE)).toBeNull();
    expect(tabPageUrl("/api/connect/google/start", BASE)).toBeNull();
    expect(tabPageUrl("/onboarding", BASE)).toBeNull();
    expect(tabPageUrl("/static/x.js", BASE)).toBeNull();
    expect(tabPageUrl("https://example.com/home", BASE)).toBeNull();
    expect(tabPageUrl("http://127.0.0.1:1787/home", BASE)).toBeNull();
    expect(tabPageUrl("javascript:alert(1)", BASE)).toBeNull();
    expect(tabPageUrl("blob:http://127.0.0.1:1777/abc", BASE)).toBeNull();
    expect(tabPageUrl("data:text/html,hi", BASE)).toBeNull();
    expect(tabPageUrl("http://[bad", BASE)).toBeNull();
  });
});

const PAGE = "/explorer/view/Users/me/a.csv";
function click(over: Partial<NewTabClick> = {}): NewTabClick {
  return {
    type: "click",
    button: 0,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    defaultPrevented: false,
    isMac: true,
    href: PAGE,
    resolved: "http://127.0.0.1:1777" + PAGE,
    target: "",
    download: false,
    ...over,
  };
}
const ask = (over: Partial<NewTabClick> = {}) => newTabClickUrl(click(over), BASE, HERE);

describe("newTabClickUrl", () => {
  test("the new-tab gestures on an in-app link: its page", () => {
    expect(ask({ metaKey: true })).toBe(PAGE);
    expect(ask({ metaKey: true, shiftKey: true })).toBe(PAGE);
    expect(ask({ type: "auxclick", button: 1 })).toBe(PAGE);
    expect(ask({ target: "_blank" })).toBe(PAGE);
    expect(ask({ target: "_BLANK" })).toBe(PAGE);
    // Off macOS the modifier is Ctrl.
    expect(ask({ isMac: false, ctrlKey: true })).toBe(PAGE);
  });

  test("a plain click, Shift, Alt, the wrong platform's modifier, another button: left alone", () => {
    expect(ask()).toBeNull();
    expect(ask({ target: "_self" })).toBeNull();
    expect(ask({ shiftKey: true })).toBeNull();
    expect(ask({ shiftKey: true, target: "_blank" })).toBeNull();
    expect(ask({ metaKey: true, altKey: true })).toBeNull();
    expect(ask({ ctrlKey: true })).toBeNull(); // macOS: Ctrl-click is the context menu
    expect(ask({ isMac: false, metaKey: true })).toBeNull();
    expect(ask({ type: "auxclick", button: 2 })).toBeNull();
    expect(ask({ button: 1, metaKey: true })).toBeNull();
  });

  test("a press a component already took is its own", () => {
    expect(ask({ metaKey: true, defaultPrevented: true })).toBeNull();
    expect(ask({ type: "auxclick", button: 1, defaultPrevented: true })).toBeNull();
  });

  test("downloads, in-page anchors, scripts and links that are no page are left alone", () => {
    expect(ask({ metaKey: true, download: true })).toBeNull();
    expect(ask({ metaKey: true, href: "#sec", resolved: "http://127.0.0.1:1777" + HERE + "#sec" })).toBeNull();
    expect(ask({ metaKey: true, href: HERE + "#sec", resolved: "http://127.0.0.1:1777" + HERE + "#sec" })).toBeNull();
    expect(ask({ metaKey: true, href: "javascript:void(0)", resolved: "javascript:void(0)" })).toBeNull();
    expect(ask({ metaKey: true, href: null })).toBeNull();
    expect(ask({ metaKey: true, href: "/api/fs/raw?path=x", resolved: "http://127.0.0.1:1777/api/fs/raw?path=x" })).toBeNull();
    expect(ask({ target: "_blank", href: "https://example.com", resolved: "https://example.com/" })).toBeNull();
  });

  test("a link to another page's anchor is that page", () => {
    expect(ask({ metaKey: true, href: "/tasks#x", resolved: "http://127.0.0.1:1777/tasks#x" })).toBe("/tasks#x");
  });

  test("a chat door is returned as it is: the host classifies it (the panel)", () => {
    const door = "/explorer/view/Users/me/app?_side=claude&session_id=s1";
    expect(ask({ metaKey: true, href: door, resolved: "http://127.0.0.1:1777" + door })).toBe(door);
  });
});
