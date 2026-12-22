// Browser tabs' native seam (SPEC §58): the combo spelling a web view hands keys
// back in, the synthetic press it becomes, the events read off native, and the
// one boot decision (hello / bye / nothing).
import { afterEach, describe, expect, test } from "bun:test";
import { installDomShim } from "./testDomShim";

installDomShim();

const {
  BROWSER_NATIVE_EVENT,
  BROWSER_NATIVE_HANDLER,
  browserHelloSent,
  browserNativePort,
  browserTabsActive,
  comboOfChord,
  comboOfKeyEvent,
  comboOfSearchSpec,
  helloKeys,
  keyEventInitOfCombo,
  parseBrowserNativeEvent,
  postBrowserNative,
  resetBrowserTabsForTests,
  startBrowserTabs,
  whenBrowserHelloSent,
} = await import("./browser-native");

type Fake = { parent?: unknown; webkit?: unknown };
const win = window as unknown as Fake;

/** A top window with the native handler, recording what is posted. */
function withHandler(): string[] {
  const posted: string[] = [];
  win.parent = window;
  win.webkit = { messageHandlers: { [BROWSER_NATIVE_HANDLER]: { postMessage: (m: string) => posted.push(m) } } };
  return posted;
}

afterEach(() => {
  delete win.parent;
  delete win.webkit;
  resetBrowserTabsForTests();
});

const KEY = { metaKey: false, ctrlKey: false, altKey: false, shiftKey: false };

describe("names", () => {
  test("the handler and the event, as the native half spells them", () => {
    expect(BROWSER_NATIVE_HANDLER).toBe("fusedBrowser");
    expect(BROWSER_NATIVE_EVENT).toBe("fused:browser-native");
  });
});

describe("combos", () => {
  test("modifiers in meta+ctrl+alt+shift order, then the key, lower case", () => {
    expect(comboOfChord({ meta: true, ctrl: false, alt: false, shift: false, key: "T" })).toBe("meta+t");
    expect(comboOfChord({ meta: true, ctrl: true, alt: true, shift: true, key: "k" })).toBe("meta+ctrl+alt+shift+k");
    expect(comboOfChord({ meta: false, ctrl: true, alt: false, shift: true, key: "[" })).toBe("ctrl+shift+[");
  });

  test("a keydown by its physical key, punctuation as its character", () => {
    expect(comboOfKeyEvent({ ...KEY, key: "t", code: "KeyT", metaKey: true })).toBe("meta+t");
    // Shift changes the character, not the key.
    expect(comboOfKeyEvent({ ...KEY, key: "T", code: "KeyT", metaKey: true, shiftKey: true })).toBe("meta+shift+t");
    expect(comboOfKeyEvent({ ...KEY, key: "1", code: "Digit1", metaKey: true })).toBe("meta+1");
    expect(comboOfKeyEvent({ ...KEY, key: "[", code: "BracketLeft", metaKey: true })).toBe("meta+[");
    expect(comboOfKeyEvent({ ...KEY, key: "Enter", code: "Enter", metaKey: true })).toBe("meta+enter");
    expect(comboOfKeyEvent({ ...KEY, key: "Meta", code: "MetaLeft", metaKey: true })).toBeNull();
  });

  test("a combo becomes a cancelable, bubbling keydown the handlers read as the real press", () => {
    expect(keyEventInitOfCombo("meta+t")).toEqual({
      key: "t",
      code: "KeyT",
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      bubbles: true,
      cancelable: true,
    });
    expect(keyEventInitOfCombo("meta+shift+k")).toMatchObject({ key: "K", code: "KeyK", metaKey: true, shiftKey: true });
    expect(keyEventInitOfCombo("ctrl+1")).toMatchObject({ key: "1", code: "Digit1", ctrlKey: true });
    expect(keyEventInitOfCombo("meta+[")).toMatchObject({ key: "[", code: "BracketLeft" });
    expect(keyEventInitOfCombo("meta+arrowleft")).toMatchObject({ key: "ArrowLeft", code: "ArrowLeft" });
    expect(keyEventInitOfCombo("alt+space")).toMatchObject({ key: " ", code: "Space", altKey: true });
    expect(keyEventInitOfCombo("")).toBeNull();
    expect(keyEventInitOfCombo("meta+")).toBeNull();
  });

  test("round trip: a press's combo comes back as that press", () => {
    for (const combo of ["meta+t", "meta+w", "meta+l", "meta+shift+m", "meta+k", "meta+shift+f", "ctrl+alt+1", "meta+/"]) {
      const init = keyEventInitOfCombo(combo)!;
      expect(comboOfKeyEvent({ key: init.key!, code: init.code!, metaKey: !!init.metaKey, ctrlKey: !!init.ctrlKey, altKey: !!init.altKey, shiftKey: !!init.shiftKey })).toBe(combo);
    }
  });

  test("the search's stored shortcut: cmd is ⌘ on a Mac, Ctrl off it", () => {
    expect(comboOfSearchSpec("cmd+k", true)).toBe("meta+k");
    expect(comboOfSearchSpec("cmd+k", false)).toBe("ctrl+k");
    expect(comboOfSearchSpec("ctrl+shift+f", true)).toBe("ctrl+shift+f");
    expect(comboOfSearchSpec("cmd+slash", true)).toBe("meta+/");
    expect(comboOfSearchSpec("k", true)).toBeNull();
  });

  test("hello's keys: new tab, close tab, address, the profile menu, History, and the search's own", () => {
    expect(helloKeys("cmd+k", true)).toEqual(["meta+t", "meta+w", "meta+l", "meta+shift+m", "meta+y", "meta+k"]);
    expect(helloKeys("alt+shift+p", true)).toEqual(["meta+t", "meta+w", "meta+l", "meta+shift+m", "meta+y", "alt+shift+p"]);
    // Unusable or unread: the default.
    expect(helloKeys(null, true)).toEqual(["meta+t", "meta+w", "meta+l", "meta+shift+m", "meta+y", "meta+k"]);
    expect(helloKeys("nonsense", true)).toEqual(["meta+t", "meta+w", "meta+l", "meta+shift+m", "meta+y", "meta+k"]);
    // Never twice.
    expect(helloKeys("cmd+t", true)).toEqual(["meta+t", "meta+w", "meta+l", "meta+shift+m", "meta+y"]);
    // Off a Mac the shell's combos are Control's.
    expect(helloKeys(null, false)).toEqual(["ctrl+t", "ctrl+w", "ctrl+l", "ctrl+shift+m", "ctrl+y", "ctrl+k"]);
  });
});

describe("parseBrowserNativeEvent", () => {
  test("the in-use marks and the site permissions answer are copied and bounded (D1788)", () => {
    expect(parseBrowserNativeEvent({ type: "capture", id: "w1", camera: true, microphone: "yes" })).toEqual({ type: "capture", id: "w1", camera: true, microphone: false });
    expect(parseBrowserNativeEvent({ type: "capture", id: "../x", camera: true })).toBeNull();
    expect(parseBrowserNativeEvent({ type: "perm-hint", id: "w1", site: "meet.example.com", kinds: ["microphone", "camera", "midi"] })).toEqual({
      type: "perm-hint",
      id: "w1",
      site: "meet.example.com",
      kinds: ["camera", "microphone"],
    });
    expect(parseBrowserNativeEvent({ type: "site-perms", id: "w1", site: "meet.example.com", perms: { camera: "allow", microphone: "nope", geolocation: "block" }, in_use: { camera: true }, reload: true })).toEqual({
      type: "site-perms",
      id: "w1",
      site: "meet.example.com",
      perms: { camera: "allow", microphone: "ask", geolocation: "block", clipboard: "ask" },
      inUse: { camera: true, microphone: false },
      reload: true,
    });
  });

  test("a pick's element is bounded, or null", () => {
    const el = { id: "x", path: "", tag: "p", text: "t".repeat(200), rect: [0, 0, 1, 1] };
    expect(parseBrowserNativeEvent({ type: "pick", id: "w3", n: 1, el })).toMatchObject({ el: { text: "t".repeat(80) } });
    for (const bad of [null, "x", { ...el, id: "", path: "" }, { ...el, tag: "" }, { ...el, rect: [0, 0, 1] }, { ...el, rect: [0, 0, 1, "1"] }, { ...el, rect: [0, 0, 1, NaN] }]) {
      expect(parseBrowserNativeEvent({ type: "pick", id: "w3", n: 1, el: bad })).toEqual({ type: "pick", id: "w3", n: 1, el: null });
    }
    expect(parseBrowserNativeEvent({ type: "pick", id: "w3", el })).toBeNull();
  });

  test("each event, copied to plain data", () => {
    expect(parseBrowserNativeEvent({ type: "hello", v: 1 })).toEqual({ type: "hello", v: 1, profiles: null, pick: false });
    expect(parseBrowserNativeEvent({ type: "hello", v: 1, profiles: true, pick: true })).toEqual({ type: "hello", v: 1, profiles: true, pick: true });
    expect(parseBrowserNativeEvent({ type: "pick", id: "w3", n: 4, el: { id: "", path: "div:nth-of-type(1)>a:nth-of-type(2)", tag: "a", text: "Go", rect: [1, 2, 3, 4] } })).toEqual({
      type: "pick",
      id: "w3",
      n: 4,
      el: { id: "", path: "div:nth-of-type(1)>a:nth-of-type(2)", tag: "a", text: "Go", rect: [1, 2, 3, 4] },
    });
    expect(parseBrowserNativeEvent({ type: "state", id: "w3", url: "https://a.b/", title: "A", loading: true, back: false, forward: true })).toEqual({
      type: "state",
      id: "w3",
      url: "https://a.b/",
      title: "A",
      loading: true,
      back: false,
      forward: true,
    });
    expect(parseBrowserNativeEvent({ type: "open", url: "https://a.b/", view: "p4", from: null })).toEqual({ type: "open", url: "https://a.b/", view: "p4", from: null, profile: null });
    expect(parseBrowserNativeEvent({ type: "fail", id: "w3", url: "https://x/", code: -105, text: "ERR_NAME_NOT_RESOLVED" })).toEqual({
      type: "fail",
      id: "w3",
      url: "https://x/",
      code: -105,
      text: "ERR_NAME_NOT_RESOLVED",
    });
    expect(parseBrowserNativeEvent({ type: "crash", id: "w3" })).toEqual({ type: "crash", id: "w3" });
    expect(parseBrowserNativeEvent({ type: "close", id: "w3" })).toEqual({ type: "close", id: "w3" });
    expect(parseBrowserNativeEvent({ type: "show", id: "w3" })).toEqual({ type: "show", id: "w3" });
    expect(parseBrowserNativeEvent({ type: "show", id: "../x" })).toBeNull();
    expect(parseBrowserNativeEvent({ type: "share", id: "w3", on: true })).toEqual({ type: "share", id: "w3", on: true });
    expect(parseBrowserNativeEvent({ type: "share", id: "w3", on: "yes" })).toEqual({ type: "share", id: "w3", on: false });
    expect(parseBrowserNativeEvent({ type: "share", id: "../x", on: true })).toBeNull();
    expect(parseBrowserNativeEvent({ type: "media", id: "w3", extra: "x" })).toEqual({ type: "media", id: "w3" });
    expect(parseBrowserNativeEvent({ type: "key", n: 12, combo: "meta+t" })).toEqual({ type: "key", n: 12, combo: "meta+t" });
    expect(parseBrowserNativeEvent({ type: "shot", id: "w3", n: 2, data: "data:image/png;base64,iVBORw0KGgo=" })).toEqual({
      type: "shot",
      id: "w3",
      n: 2,
      data: "data:image/png;base64,iVBORw0KGgo=",
    });
  });

  test("what this version does not know, or a bad id, is ignored", () => {
    expect(parseBrowserNativeEvent(null)).toBeNull();
    expect(parseBrowserNativeEvent({ type: "nope" })).toBeNull();
    expect(parseBrowserNativeEvent({ type: "state", id: "bad id!" })).toBeNull();
    expect(parseBrowserNativeEvent({ type: "open", url: "" })).toBeNull();
    // A junk `view` is no view.
    expect(parseBrowserNativeEvent({ type: "open", url: "https://a/", view: "x y" })).toMatchObject({ view: null });
    // A popup opened blank: no url yet, its view already made.
    expect(parseBrowserNativeEvent({ type: "open", url: null, view: "p4", from: "w3" })).toEqual({ type: "open", url: null, view: "p4", from: "w3", profile: null });
    // The opener's profile (D1741): a well-formed id, else none.
    expect(parseBrowserNativeEvent({ type: "open", url: "https://a/", view: null, from: "w3", profile: "bp_0123456789ab" })).toMatchObject({ profile: "bp_0123456789ab" });
    expect(parseBrowserNativeEvent({ type: "open", url: "https://a/", view: null, from: "w3", profile: "../etc" })).toMatchObject({ profile: null });
    expect(parseBrowserNativeEvent({ type: "open", url: null, view: null, from: "w3" })).toBeNull();
    // A picture is a PNG data URL and nothing else: anything more is no picture.
    expect(parseBrowserNativeEvent({ type: "shot", id: "w3", n: 2, data: null })).toMatchObject({ data: null });
    expect(parseBrowserNativeEvent({ type: "shot", id: "w3", n: 2, data: 'data:image/png;base64,AA");x:url("y' })).toMatchObject({ data: null });
    expect(parseBrowserNativeEvent({ type: "shot", id: "w3", n: 2, data: "data:image/svg+xml;base64,AA==" })).toMatchObject({ data: null });
    expect(parseBrowserNativeEvent({ type: "shot", id: "w3", data: "data:image/png;base64,AA==" })).toBeNull();
  });

  test("a tab's Listen switch (D1781): known states only, plain lines", () => {
    expect(parseBrowserNativeEvent({ type: "listen", id: "w3", state: "listening", detail: null, site: "meet.google.com" })).toEqual({
      type: "listen",
      id: "w3",
      state: "listening",
      detail: null,
      site: "meet.google.com",
    });
    expect(parseBrowserNativeEvent({ type: "listen", id: "w3", state: "loud", detail: "", site: 3 })).toEqual({ type: "listen", id: "w3", state: "off", detail: null, site: null });
    expect(parseBrowserNativeEvent({ type: "listen", id: "bad id", state: "listening" })).toBeNull();
    // The live view's picture (D1786): levels clamped, lines checked and capped.
    const live = parseBrowserNativeEvent({
      type: "listen-live", id: "w3", others: 4, you: -1, heard_others: true, you_muted: true, sources: 2, since: 100,
      lines: [{ who: "Bot", text: "x" }, { who: "Others", text: "y".repeat(300), final: true }, { who: "You", text: "half", final: 0 }],
    });
    expect(live).toEqual({
      type: "listen-live", id: "w3", others: 1, you: 0, heardOthers: true, heardYou: false, youMuted: true, youOn: true,
      sources: 2, since: 100, lines: [{ who: "Others", text: "y".repeat(200), final: true }, { who: "You", text: "half", final: false }],
      captions: "none", diag: { streams: 0, arriving: null, captured: false, way: "" }, speaking: null,
    });
    // The call's captions and the capture's facts (D1787): checked, a speaker kept.
    const cap = parseBrowserNativeEvent({
      type: "listen-live", id: "w3", captions: "used", diag: { streams: 4, arriving: true, captured: 1, way: "clone" },
      lines: [{ who: "Others", text: "hi", final: true, speaker: "Ada" }],
    });
    expect(cap && cap.type === "listen-live" && cap.captions).toBe("used");
    expect(parseBrowserNativeEvent({ type: "listen-live", id: "w3", speaking: "Sina Kashuk" })).toMatchObject({ speaking: "Sina Kashuk" });
    expect(cap && cap.type === "listen-live" && cap.diag).toEqual({ streams: 4, arriving: true, captured: false, way: "clone" });
    expect(cap && cap.type === "listen-live" && cap.lines[0]).toEqual({ who: "Others", text: "hi", final: true, speaker: "Ada" });
    expect(parseBrowserNativeEvent({ type: "listen-live", id: "w3", captions: "loud" })).toMatchObject({ captions: "none" });
    expect(parseBrowserNativeEvent({ type: "listen-live", id: "bad id" })).toBeNull();
  });
});

describe("the boot decision", () => {
  test("no handler: nothing posted, nothing on", () => {
    startBrowserTabs(true, () => Promise.resolve("cmd+k"));
    expect(browserNativePort()).toBeNull();
    expect(postBrowserNative({ op: "bye" })).toBe(false);
    expect(browserTabsActive()).toBe(false);
  });

  test("a frame's handler is never reached: only the top document talks to native", () => {
    withHandler();
    win.parent = {};
    expect(browserNativePort()).toBeNull();
  });

  test("handler here, feature off: a bye", () => {
    const posted = withHandler();
    startBrowserTabs(false, () => Promise.resolve("cmd+k"));
    expect(posted).toEqual([JSON.stringify({ op: "bye" })]);
    expect(browserTabsActive()).toBe(false);
  });

  test("on: the hello goes once the shortcut is read, and those waiting on it run", async () => {
    const posted = withHandler();
    let ran = 0;
    whenBrowserHelloSent(() => ran++);
    startBrowserTabs(true, () => Promise.resolve("cmd+shift+p"));
    expect(browserTabsActive()).toBe(true);
    expect(browserHelloSent()).toBe(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(browserHelloSent()).toBe(true);
    expect(ran).toBe(1);
    expect(posted.map((m) => JSON.parse(m))).toEqual([{ op: "hello", v: 1, keys: [...helloKeys(null).slice(0, 5), expect.any(String)] }]);
  });
});

describe("call events (D1791, D1792)", () => {
  test("call-cards: checked, capped to the last 4, a bad chat id dropped", () => {
    const card = (i: number) => ({ id: "q" + i, who: "Sina", question: "Q?", state: "answered", answer: "a", note: "", chat: "s1", at: 5 });
    const ev = parseBrowserNativeEvent({ type: "call-cards", id: "w3", cards: [card(1), card(2), card(3), card(4), { ...card(5), chat: "a b", who: "" }, { id: "x", state: "odd" }] });
    expect(ev?.type).toBe("call-cards");
    const cards = (ev as { cards: { id: string; who: string; chat: string }[] }).cards;
    expect(cards.map((c) => c.id)).toEqual(["q3", "q4", "q5"]);
    expect(cards[2]).toMatchObject({ who: "Someone", chat: "" });
    expect(parseBrowserNativeEvent({ type: "call-cards", id: "w3", cards: "no" })).toEqual({ type: "call-cards", id: "w3", cards: [] });
  });
  test("call-chat needs a session id; call-notes falls back to pending", () => {
    expect(parseBrowserNativeEvent({ type: "call-chat", id: "w3", chat: "abc-1" })).toEqual({ type: "call-chat", id: "w3", chat: "abc-1" });
    expect(parseBrowserNativeEvent({ type: "call-chat", id: "w3", chat: "a b" })).toBeNull();
    expect(parseBrowserNativeEvent({ type: "call-notes", id: "w3", state: "odd", site: "meet.google.com", path: "/x-notes.md", chat: 3, shown: 1 })).toEqual({
      type: "call-notes",
      id: "w3",
      state: "pending",
      site: "meet.google.com",
      path: "/x-notes.md",
      transcript: "",
      chat: "",
      shown: false,
    });
    // The two no-notes states and the transcript path pass through.
    for (const state of ["short", "off"] as const) {
      expect(parseBrowserNativeEvent({ type: "call-notes", id: "w3", state, site: "meet.google.com", path: "", transcript: "/x.md", chat: "abc-1", shown: true })).toEqual({
        type: "call-notes",
        id: "w3",
        state,
        site: "meet.google.com",
        path: "",
        transcript: "/x.md",
        chat: "abc-1",
        shown: true,
      });
    }
  });
});
