// Browser tabs' pure half (SPEC §58): the page's address codec, what the address
// field loads, what it shows, and the holes' geometry.
import { describe, expect, test } from "bun:test";
import {
  capturePhrase,
  originOf,
  rawHostOf,
  permHintText,
  listenOffered,
  adoptIdOf,
  blankLike,
  blankStartUrl,
  browserPageUrl,
  chatOf,
  driveShown,
  isStartPage,
  keptOf,
  runningChats,
  START_PAGE_URL,
  startPageUrl,
  profileOf,
  sameBrowserPage,
  displayUrl,
  failReason,
  fieldAddress,
  finishHoles,
  frameFocusTarget,
  hostOf,
  intersect,
  isProfileMenuKey,
  MAX_HOLES,
  normalizeAddress,
  rectTuple,
  slotInHost,
  annRoundOn,
  STAND_IN_BLANK_CLASS,
  STAND_IN_SRCDOC,
  webUrlOf,
  zoomStepOf,
  homeKeyOf,
} from "./browser-lib";
import { BROWSER_URL } from "../workspace-lib";

describe("the page's address", () => {
  test("is workspace-lib's browser page", () => {
    expect(browserPageUrl(null)).toBe(BROWSER_URL);
  });

  test("round trip: the web url, encoded whole, and an adopted view", () => {
    const web = "https://example.com/a b?x=1&y=2#frag";
    const page = browserPageUrl(web);
    expect(page).toBe("/browser?url=" + encodeURIComponent(web));
    // Read back canonical (the space as %20): what native will load.
    const canon = "https://example.com/a%20b?x=1&y=2#frag";
    expect(webUrlOf(page)).toBe(canon);
    expect(webUrlOf("http://127.0.0.1:1777" + page)).toBe(canon);
    const adopted = browserPageUrl(web, { adopt: "p4" });
    expect(adopted).toBe(page + "&_v=p4");
    expect(adoptIdOf(adopted)).toBe("p4");
    expect(webUrlOf(adopted)).toBe(canon);
    expect(adoptIdOf(page)).toBeNull();
  });

  test("only an http(s) web url survives; another page names none", () => {
    expect(webUrlOf("/browser")).toBeNull();
    expect(webUrlOf("/browser?url=" + encodeURIComponent("javascript:alert(1)"))).toBeNull();
    expect(webUrlOf("/browser?url=" + encodeURIComponent("file:///etc/passwd"))).toBeNull();
    expect(webUrlOf("/browser?url=%E0%A4%A")).toBeNull();
    expect(webUrlOf("/home?url=" + encodeURIComponent("https://a.com/"))).toBeNull();
  });

  test("a junk view id is never written nor read", () => {
    expect(browserPageUrl("https://a.com/", { adopt: "bad id" })).toBe("/browser?url=" + encodeURIComponent("https://a.com/"));
    expect(adoptIdOf("/browser?_v=bad%20id")).toBeNull();
  });
});

describe("the page's profile and chat (D1741, D1742)", () => {
  const P = "bp_0123456789ab";
  test("written in a fixed order, each only when well formed, and read back", () => {
    const page = browserPageUrl("https://a.com/", { profile: P, chat: "sess-1", adopt: "p4" });
    expect(page).toBe("/browser?url=" + encodeURIComponent("https://a.com/") + "&profile=" + P + "&chat=sess-1&_v=p4");
    expect(profileOf(page)).toBe(P);
    expect(chatOf(page)).toBe("sess-1");
    expect(adoptIdOf(page)).toBe("p4");
    expect(webUrlOf(page)).toBe("https://a.com/");
    expect(keptOf(page)).toEqual({ profile: P, chat: "sess-1", start: false });
    expect(browserPageUrl(null, { profile: P })).toBe("/browser?profile=" + P);
  });

  test("a junk profile or chat is never written nor read (a profile id becomes a path)", () => {
    expect(browserPageUrl(null, { profile: "../../etc", chat: "a b" })).toBe("/browser");
    expect(profileOf("/browser?profile=bp_XYZ")).toBeNull();
    expect(profileOf("/browser?profile=" + encodeURIComponent("bp_0123456789ab/..") )).toBeNull();
    expect(chatOf("/browser?chat=a%20b")).toBeNull();
    // Another page has neither.
    expect(profileOf("/home?profile=" + P)).toBeNull();
  });

  test("the same page: the web page and the profile, a missing one the default's", () => {
    const Q = "bp_ba9876543210";
    const a = browserPageUrl("https://a.com/x", { profile: P });
    expect(sameBrowserPage(a, browserPageUrl("https://a.com/x", { profile: P, chat: "s", adopt: "v1" }), P)).toBe(true);
    expect(sameBrowserPage(a, browserPageUrl("https://a.com/x"), P)).toBe(true);
    expect(sameBrowserPage(a, browserPageUrl("https://a.com/x"), Q)).toBe(false);
    expect(sameBrowserPage(a, browserPageUrl("https://a.com/x", { profile: Q }), P)).toBe(false);
    expect(sameBrowserPage(a, browserPageUrl("https://a.com/y", { profile: P }), P)).toBe(false);
    // Profiles unknown (off): the web page alone, as before.
    expect(sameBrowserPage(browserPageUrl("https://a.com/x"), browserPageUrl("https://a.com/x", { chat: "s" }), null)).toBe(true);
    expect(sameBrowserPage("/home", "/home", null)).toBe(false);
  });
});

describe("the start page (D1740)", () => {
  const P = "bp_0123456789ab";
  test("every new tab is Google, marked, in the profile asked for (none: the default)", () => {
    expect(START_PAGE_URL).toBe("https://www.google.com/");
    expect(startPageUrl(P)).toBe("/browser?url=" + encodeURIComponent(START_PAGE_URL) + "&profile=" + P + "&start=1");
    expect(startPageUrl(null)).toBe("/browser?url=" + encodeURIComponent(START_PAGE_URL) + "&start=1");
    expect(startPageUrl()).toBe(startPageUrl(null));
    expect(webUrlOf(startPageUrl(P))).toBe(START_PAGE_URL);
    expect(profileOf(startPageUrl(P))).toBe(P);
  });

  test("read back only as `start=1` on a web page; a blank tab is never one", () => {
    expect(isStartPage(startPageUrl(P))).toBe(true);
    expect(isStartPage("http://127.0.0.1:1/browser?url=" + encodeURIComponent(START_PAGE_URL) + "&start=1")).toBe(true);
    expect(isStartPage(browserPageUrl(START_PAGE_URL, { profile: P }))).toBe(false);
    expect(isStartPage("/browser?url=" + encodeURIComponent(START_PAGE_URL) + "&start=0")).toBe(false);
    expect(isStartPage("/browser?start=1")).toBe(false);
    expect(browserPageUrl(null, { start: true })).toBe("/browser");
    expect(isStartPage("/home?url=" + encodeURIComponent(START_PAGE_URL) + "&start=1")).toBe(false);
  });

  test("kept across a reload, a reopen and a profile switch; the page drops it itself", () => {
    const page = startPageUrl(P);
    expect(keptOf(page)).toEqual({ profile: P, chat: null, start: true });
    const attached = browserPageUrl(webUrlOf(page), { ...keptOf(page), chat: "s1" });
    expect(isStartPage(attached)).toBe(true);
    expect(chatOf(attached)).toBe("s1");
    expect(isStartPage(browserPageUrl("https://a.com/", { ...keptOf(page), start: false }))).toBe(false);
  });

  test("a blank tab becomes it, profile and chat kept; a web page, an adopted popup or another page never", () => {
    expect(blankStartUrl("/browser")).toBe(startPageUrl(null));
    expect(blankStartUrl(browserPageUrl(null, { profile: P }))).toBe(startPageUrl(P));
    expect(blankStartUrl("http://127.0.0.1:1/browser?profile=" + P + "#x")).toBe(startPageUrl(P));
    const chat = blankStartUrl(browserPageUrl(null, { profile: P, chat: "s1" }));
    expect(chat).toBe(browserPageUrl(START_PAGE_URL, { profile: P, chat: "s1", start: true }));
    expect(isStartPage(chat!)).toBe(true);
    // Not a web page: blank too.
    expect(blankStartUrl("/browser?url=" + encodeURIComponent("javascript:alert(1)"))).toBe(startPageUrl(null));
    // A popup native made, waiting for its own location: stays blank.
    expect(blankStartUrl(browserPageUrl(null, { profile: P, adopt: "p4" }))).toBeNull();
    expect(blankStartUrl(browserPageUrl("https://a.com/", { profile: P }))).toBeNull();
    expect(blankStartUrl(startPageUrl(P))).toBeNull();
    expect(blankStartUrl("/home")).toBeNull();
    expect(blankStartUrl("/browser-history?profile=" + P)).toBeNull();
  });

  test("never part of which page a tab is on", () => {
    expect(sameBrowserPage(startPageUrl(P), browserPageUrl(START_PAGE_URL, { profile: P }), P)).toBe(true);
    expect(sameBrowserPage(startPageUrl(null), browserPageUrl(START_PAGE_URL), null)).toBe(true);
    expect(sameBrowserPage(startPageUrl(P), startPageUrl("bp_ba9876543210"), P)).toBe(false);
  });

  test("an untouched start page is blank for what replaces a blank tab; any other page is not", () => {
    expect(blankLike("/browser")).toBe(true);
    expect(blankLike(browserPageUrl(null, { profile: P }))).toBe(true);
    expect(blankLike(startPageUrl(P))).toBe(true);
    expect(blankLike(browserPageUrl(START_PAGE_URL, { profile: P }))).toBe(false);
    expect(blankLike(browserPageUrl("https://a.com/"))).toBe(false);
  });
});

describe("normalizeAddress", () => {
  const search = (q: string) => "https://www.google.com/search?q=" + encodeURIComponent(q);

  test("a full http(s) url stays", () => {
    expect(normalizeAddress("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(normalizeAddress("  http://example.com  ")).toBe("http://example.com/");
  });

  test("a local address over http", () => {
    expect(normalizeAddress("localhost")).toBe("http://localhost/");
    expect(normalizeAddress("localhost:3000/x")).toBe("http://localhost:3000/x");
    expect(normalizeAddress("127.0.0.1")).toBe("http://127.0.0.1/");
    expect(normalizeAddress("192.168.1.20:8080/a")).toBe("http://192.168.1.20:8080/a");
    expect(normalizeAddress("[::1]:3000")).toBe("http://[::1]:3000/");
    // A bare host with a port: a dev server on the local network.
    expect(normalizeAddress("devbox:8080")).toBe("http://devbox:8080/");
    expect(normalizeAddress("my-mac:5173/app?x=1")).toBe("http://my-mac:5173/app?x=1");
  });

  test("a dotted name with no space over https", () => {
    expect(normalizeAddress("example.com")).toBe("https://example.com/");
    expect(normalizeAddress("example.com/path?q=1")).toBe("https://example.com/path?q=1");
    expect(normalizeAddress("example.com:8443/x")).toBe("https://example.com:8443/x");
  });

  test("another scheme is never loaded: it is searched for", () => {
    for (const t of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,hi", "about:blank", "mailto:a@b.co", "chrome://settings"]) {
      expect(normalizeAddress(t)).toBe(search(t));
    }
  });

  test("other text is a search; empty is nothing", () => {
    expect(normalizeAddress("cats")).toBe(search("cats"));
    expect(normalizeAddress("what is example.com")).toBe(search("what is example.com"));
    expect(normalizeAddress("999.1.1.1")).toBe(search("999.1.1.1"));
    expect(normalizeAddress("   ")).toBeNull();
  });
});

describe("what the field and the tab say", () => {
  test("displayUrl drops a lone trailing slash only", () => {
    expect(displayUrl("https://example.com/")).toBe("https://example.com");
    expect(displayUrl("https://example.com/a/")).toBe("https://example.com/a/");
    expect(displayUrl("https://example.com/?q=1")).toBe("https://example.com/?q=1");
    expect(displayUrl(null)).toBe("");
  });

  test("displayUrl never shows a user:password@ (it would read as another site)", () => {
    expect(displayUrl("https://www.paypal.com@evil.example/")).toBe("https://evil.example");
    expect(displayUrl("https://u:p@evil.example/a?b=1")).toBe("https://evil.example/a?b=1");
    expect(displayUrl("http://user@localhost:3000/x/")).toBe("http://localhost:3000/x/");
  });

  test("fieldAddress: where the view really is, never the last web address", () => {
    expect(fieldAddress("https://accounts.example/", true)).toBe("https://accounts.example");
    // The popup was sent off the site: the field says so.
    expect(fieldAddress("about:blank", true)).toBe("about:blank");
    expect(fieldAddress("blob:https://evil.example/5f0c", true)).toBe("blob:https://evil.example/5f0c");
    expect(fieldAddress("data:text/html,hi", true)).toBe("data:text/html,hi");
    // Nothing heard yet, or a popup still blank from its birth.
    expect(fieldAddress(null, false)).toBe("");
    expect(fieldAddress("", true)).toBe("");
    expect(fieldAddress("about:blank", false)).toBe("");
  });

  test("hostOf names the site", () => {
    expect(hostOf("https://www.example.com/a")).toBe("example.com");
    expect(hostOf("http://localhost:3000/")).toBe("localhost");
    expect(hostOf("nope")).toBeNull();
    expect(hostOf(null)).toBeNull();
  });

  test("failReason says it plainly", () => {
    expect(failReason(-105, "ERR_NAME_NOT_RESOLVED")).toBe("The address could not be found");
    expect(failReason(-137, "")).toBe("The address could not be found");
    expect(failReason(-102, "")).toBe("The site refused the connection");
    expect(failReason(-106, "")).toBe("No internet connection");
    expect(failReason(-118, "")).toBe("The site took too long to respond");
    expect(failReason(-7, "")).toBe("The site took too long to respond");
    expect(failReason(-200, "ERR_CERT_COMMON_NAME_INVALID")).toBe("ERR_CERT_COMMON_NAME_INVALID");
  });
});

describe("frameFocusTarget", () => {
  const AT_REST = { pressing: false, addressing: false, wantsField: false, fieldActive: false, restActive: true, viewShown: true };

  test("handed back with nothing of the page's focused: the web view", () => {
    expect(frameFocusTarget(AT_REST)).toBe("view");
  });

  test("a blank tab holds its field whoever focuses the frame, until it has it", () => {
    expect(frameFocusTarget({ ...AT_REST, wantsField: true, viewShown: false })).toBe("field");
    expect(frameFocusTarget({ ...AT_REST, wantsField: true, viewShown: false, fieldActive: true, restActive: false })).toBe("none");
  });

  test("a press on the bar, the page focusing its field, or a control of its own focused: nothing", () => {
    expect(frameFocusTarget({ ...AT_REST, pressing: true })).toBe("none");
    expect(frameFocusTarget({ ...AT_REST, addressing: true })).toBe("none");
    expect(frameFocusTarget({ ...AT_REST, restActive: false })).toBe("none");
    expect(frameFocusTarget({ ...AT_REST, fieldActive: true, restActive: false })).toBe("none");
  });

  test("no view on screen (a failed page, a blank one the reader left): nothing", () => {
    expect(frameFocusTarget({ ...AT_REST, viewShown: false })).toBe("none");
  });
});

describe("holes", () => {
  const slot = { x: 0, y: 48, width: 800, height: 600 };

  test("intersect", () => {
    expect(intersect(slot, { x: 790, y: 40, width: 20, height: 20 })).toEqual({ x: 790, y: 48, width: 10, height: 12 });
    expect(intersect(slot, { x: 900, y: 40, width: 20, height: 20 })).toBeNull();
  });

  test("clipped to the slot, rounded to the half pixel, the radius kept only while whole", () => {
    expect(finishHoles([{ x: 10.26, y: 60.74, width: 100.1, height: 40, r: 8.2 }], slot)).toEqual([{ x: 10.5, y: 60.5, width: 100, height: 40, r: 8 }]);
    // Sticking out of the slot: sent whole, radius and all (native cuts it).
    expect(finishHoles([{ x: 700, y: 20, width: 200, height: 100, r: 8 }], slot)).toEqual([{ x: 700, y: 20, width: 200, height: 100, r: 8 }]);
    expect(finishHoles([{ x: 900, y: 0, width: 10, height: 10, r: 0 }], slot)).toEqual([]);
  });

  test("a hole inside another goes; two equal ones are one", () => {
    const big = { x: 100, y: 100, width: 300, height: 300, r: 0 };
    const inner = { x: 120, y: 120, width: 10, height: 10, r: 0 };
    expect(finishHoles([inner, big, { ...big }], slot)).toEqual([big]);
    // A rounded hole's corners are not part of it: a box there is kept.
    const round = { ...big, r: 20 };
    expect(finishHoles([{ x: 101, y: 101, width: 4, height: 4, r: 0 }, round], slot)).toHaveLength(2);
  });

  test("too many: the whole slot, so nothing of the app's is left covered", () => {
    const many = Array.from({ length: MAX_HOLES + 1 }, (_, i) => ({ x: i * 20, y: 50, width: 10, height: 10, r: 0 }));
    expect(finishHoles(many, slot)).toEqual([{ ...slot, r: 0 }]);
    expect(finishHoles(many.slice(0, MAX_HOLES), slot)).toHaveLength(MAX_HOLES);
  });

  test("slotInHost: the slot moved into host px and cut to its frame and container", () => {
    const frame = { x: 0, y: 40, width: 800, height: 600 };
    const container = { x: 0, y: 40, width: 800, height: 560 };
    expect(slotInHost({ x: 0, y: 36, width: 800, height: 400 }, { x: 0, y: 40 }, [frame, container])).toEqual({ x: 0, y: 76, width: 800, height: 400 });
    // A page reporting a slot bigger than its frame (or up over the strip).
    expect(slotInHost({ x: -50, y: -40, width: 2000, height: 2000 }, { x: 0, y: 40 }, [frame])).toEqual(frame);
    // A frame briefly taller than its container.
    expect(slotInHost({ x: 0, y: 0, width: 800, height: 600 }, { x: 0, y: 40 }, [frame, container])).toEqual(container);
    // Nothing of it inside: hidden.
    expect(slotInHost({ x: 900, y: 0, width: 10, height: 10 }, { x: 0, y: 40 }, [frame])).toBeNull();
  });

  test("a rect as the protocol's tuple", () => {
    // Rounded inward: never past the box it was cut to.
    expect(rectTuple({ x: 0.3, y: 48.24, width: 799.9, height: 600 })).toEqual([0.5, 48.5, 799.5, 599.5]);
    expect(rectTuple({ x: 1.375, y: 0, width: 1, height: 10 })).toEqual([1.5, 0, 0.5, 10]);
    expect(rectTuple({ x: 232, y: 84, width: 1000, height: 734 })).toEqual([232, 84, 1000, 734]);
  });
});

describe("zoomStepOf", () => {
  const k = (key: string, code: string, mods: Partial<{ metaKey: boolean; ctrlKey: boolean; altKey: boolean }> = {}) =>
    zoomStepOf({ key, code, metaKey: true, ctrlKey: false, altKey: false, ...mods });

  test("⌘= / ⌘+ zoom in, ⌘− / ⌘_ zoom out", () => {
    expect(k("=", "Equal")).toBe("zoom_in");
    expect(k("+", "Equal")).toBe("zoom_in");
    expect(k("+", "NumpadAdd")).toBe("zoom_in");
    expect(k("-", "Minus")).toBe("zoom_out");
    expect(k("_", "Minus")).toBe("zoom_out");
  });

  test("never without ⌘, never with Control or Option, never another key", () => {
    expect(k("=", "Equal", { metaKey: false })).toBeNull();
    expect(k("=", "Equal", { ctrlKey: true })).toBeNull();
    expect(k("-", "Minus", { altKey: true })).toBeNull();
    expect(k("0", "Digit0")).toBeNull();
  });
});

describe("annRoundOn", () => {
  // The stand-in's document, as much of it as the check reads.
  const docOf = (o: { bar?: "shown" | "hidden" | null; margin?: string }) => ({
    documentElement: { style: { marginTop: o.margin ?? "" } },
    querySelector: (sel: string) =>
      sel === "[data-fused-annotate]" && o.bar
        ? { shadowRoot: { querySelector: (s: string) => (s === ".annbar.show" && o.bar === "shown" ? {} : null) } }
        : null,
  });

  test("on while a chat's bar shows, or its margin is still on the root (a send's picture)", () => {
    expect(annRoundOn(docOf({ bar: "shown" }))).toBe(true);
    expect(annRoundOn(docOf({ bar: "hidden", margin: "43px" }))).toBe(true);
  });

  test("off with the layer alone: a chat targets the page whether or not a round is on", () => {
    expect(annRoundOn(docOf({ bar: "hidden" }))).toBe(false);
    expect(annRoundOn(docOf({}))).toBe(false);
  });
});

describe("the stand-in's document", () => {
  test("has a blank for a round without a picture: words drawn by CSS, never an element a note could anchor to", () => {
    expect(STAND_IN_SRCDOC).toContain("body." + STAND_IN_BLANK_CLASS + "::after{");
    expect(STAND_IN_SRCDOC).toContain("pointer-events:none");
    expect(STAND_IN_SRCDOC).toContain("<body></body>");
  });
});

describe("⌘⇧M, the profile menu (D1741)", () => {
  const k = (key: string, code: string, o: Partial<{ shiftKey: boolean; altKey: boolean; repeat: boolean }> = {}) => ({ key, code, shiftKey: true, altKey: false, ...o });
  test("the primary key with Shift and M, by the character or the physical key", () => {
    expect(isProfileMenuKey(k("M", "KeyM"), true)).toBe(true);
    expect(isProfileMenuKey(k("µ", "KeyM"), true)).toBe(true);
    expect(isProfileMenuKey(k("M", "KeyM"), false)).toBe(false);
    expect(isProfileMenuKey(k("m", "KeyM", { shiftKey: false }), true)).toBe(false);
    expect(isProfileMenuKey(k("M", "KeyM", { altKey: true }), true)).toBe(false);
    expect(isProfileMenuKey(k("M", "KeyM", { repeat: true }), true)).toBe(false);
  });
});

describe("the drive mark (D1745)", () => {
  test("shown while a call is on, or while the chat that drove it runs", () => {
    const running = runningChats([
      { key: "s1", status: "in_progress" },
      { key: "s2", status: "done" },
      { key: "s3", status: "needs_attention" },
    ]);
    expect([...running]).toEqual(["s1", "s3"]);
    expect(driveShown(undefined, running)).toBe(false);
    expect(driveShown({ on: true, chat: null }, running)).toBe(true);
    expect(driveShown({ on: false, chat: "s1" }, running)).toBe(true);
    expect(driveShown({ on: false, chat: "s2" }, running)).toBe(false);
    expect(driveShown({ on: false, chat: null }, running)).toBe(false);
  });
});

describe("Listen is offered (D1781 / SPEC BT-26)", () => {
  test("only with Assisted calls and suggested actions on under Browser (D1815)", () => {
    expect(listenOffered({ browser: { enabled: true }, browser_assist: { enabled: true } })).toBe(true);
    expect(listenOffered({ browser: { enabled: true }, browser_assist: { enabled: false } })).toBe(false);
    expect(listenOffered({ browser: { enabled: true } })).toBe(false);
    expect(listenOffered({ browser: { enabled: false }, browser_assist: { enabled: true } })).toBe(false);
    expect(listenOffered({})).toBe(false);
    expect(listenOffered(null)).toBe(false);
    expect(listenOffered(null)).toBe(false);
  });
});

describe("the in-use marks' words (D1788)", () => {
  test("captions and the remembered-Allow line", () => {
    expect(capturePhrase(null)).toBe("");
    expect(capturePhrase({ camera: true, microphone: false })).toBe("Using your camera");
    expect(capturePhrase({ camera: false, microphone: true })).toBe("Using your microphone");
    expect(capturePhrase({ camera: true, microphone: true })).toBe("Using your camera and microphone");
    expect(permHintText("meet.google.com", ["camera", "microphone"])).toBe("Camera and microphone allowed for meet.google.com");
    expect(permHintText("x.test", ["microphone"])).toBe("Microphone allowed for x.test");
    expect(permHintText("x.test", ["camera", "microphone", "geolocation"])).toBe("Camera, microphone and location allowed for x.test");
    expect(permHintText("", ["camera"])).toBe("");
  });
});

describe("a site's identity for the bar's permissions (D1788)", () => {
  test("origin = scheme, host and port; host as native names it", () => {
    expect(originOf("https://meet.google.com/abc")).toBe("https://meet.google.com");
    expect(originOf("http://meet.google.com/abc")).not.toBe(originOf("https://meet.google.com/abc"));
    expect(originOf("http://localhost:3000/x")).not.toBe(originOf("http://localhost:5173/x"));
    expect(originOf("about:blank")).toBe("");
    expect(originOf(null)).toBe("");
    expect(rawHostOf("https://www.Example.com/x")).toBe("www.example.com");
    expect(rawHostOf("https://bücher.example/")).toBe("xn--bcher-kva.example");
    expect(rawHostOf("nope")).toBe("");
  });
});

test("a tab's folder is asked for once per site, and a search apart from the engine's other pages (D1816)", () => {
  const key = homeKeyOf("https://www.reddit.com/r/a");
  expect(homeKeyOf("https://www.reddit.com/")).toBe(key);
  expect(homeKeyOf("https://github.com/")).not.toBe(key);
  const search = homeKeyOf("https://www.google.com/search?q=x");
  expect(homeKeyOf("https://www.google.com/")).toBe(search);
  expect(homeKeyOf("https://www.google.com/maps")).not.toBe(search);
  expect(homeKeyOf("about:blank")).toBeNull();
  expect(homeKeyOf(null)).toBeNull();
});
