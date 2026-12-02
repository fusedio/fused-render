// The in-app search's shortcut (SPEC §57): parsing, matching on either platform, its label, and the recorder.
import { describe, expect, test } from "bun:test";
import {
  chordMatches,
  applySearchHotkeyRead,
  installSearchKey,
  keyName,
  modalShowing,
  modalUpIn,
  parseSearchSpec,
  searchChordLabel,
  searchChordParts,
  searchHotkey,
  searchKeyRefusal,
  resetSearchKeyForTests,
  specFromEvent,
  type SearchChord,
} from "./search-key";

const chord = (o: Partial<SearchChord>): SearchChord => ({
  code: "KeyK", key: "k", ctrl: false, alt: false, shift: false, meta: false, ...o,
});
const ev = (o: Partial<{ code: string; key: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean }>) => ({
  code: "KeyK", key: "k", ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...o,
});

describe("parseSearchSpec / keyName", () => {
  test("the launcher's spec syntax", () => {
    expect(keyName("KeyK")).toBe("k");
    expect(keyName("Digit1")).toBe("1");
    expect(keyName("Space")).toBe("space");
    expect(keyName("grave")).toBe("backquote");
    expect(parseSearchSpec("cmd+k")?.key).toBe("k");
    expect([...(parseSearchSpec("command+shift+KeyF")?.mods ?? [])].sort()).toEqual(["cmd", "shift"]);
  });
  test("no key, an unknown modifier, or ⇧ alone is not a shortcut", () => {
    expect(parseSearchSpec("k")).toBeNull();
    expect(parseSearchSpec("hyper+k")).toBeNull();
    expect(parseSearchSpec("shift+k")).toBeNull();
    expect(parseSearchSpec("alt+k")).not.toBeNull();
  });
});

describe("chordMatches", () => {
  test("⌘K on a Mac, Ctrl+K off it, from the one default spec", () => {
    expect(chordMatches(chord({ meta: true }), "cmd+k", true)).toBe(true);
    expect(chordMatches(chord({ ctrl: true }), "cmd+k", true)).toBe(false);
    expect(chordMatches(chord({ ctrl: true }), "cmd+k", false)).toBe(true);
    expect(chordMatches(chord({ meta: true }), "cmd+k", false)).toBe(false);
  });
  test("exactly its modifiers", () => {
    expect(chordMatches(chord({ meta: true, shift: true }), "cmd+k", true)).toBe(false);
    expect(chordMatches(chord({ meta: true, shift: true, code: "KeyF", key: "F" }), "shift+cmd+f", true)).toBe(true);
  });
  test("by physical key, or by the letter typed (another layout)", () => {
    expect(chordMatches(chord({ meta: true, code: "KeyV", key: "k" }), "cmd+k", true)).toBe(true);
    expect(chordMatches(chord({ alt: true, code: "KeyK", key: "˚" }), "alt+k", true)).toBe(true);
    expect(chordMatches(chord({ meta: true, code: "KeyJ", key: "j" }), "cmd+k", true)).toBe(false);
  });
  test("an unusable spec matches nothing", () => {
    expect(chordMatches(chord({ shift: true }), "shift+k", true)).toBe(false);
  });
});

describe("searchChordLabel", () => {
  test("the platform's chord spelling", () => {
    expect(searchChordLabel("cmd+k", true)).toBe("⌘K");
    expect(searchChordLabel("shift+cmd+f", true)).toBe("⇧⌘F");
    expect(searchChordLabel("cmd+k", false)).toBe("Ctrl+K");
    expect(searchChordLabel("ctrl+shift+f", false)).toBe("Ctrl+Shift+F");
    expect(searchChordLabel("alt+space", false)).toBe("Alt+Space");
  });
});

describe("specFromEvent (the Settings recorder)", () => {
  test("Mac: ⌘ is cmd, ⌃ is ctrl", () => {
    expect(specFromEvent(ev({ metaKey: true }), true)).toBe("cmd+k");
    expect(specFromEvent(ev({ ctrlKey: true, shiftKey: true, code: "KeyF" }), true)).toBe("ctrl+shift+f");
  });
  test("off a Mac: Ctrl is recorded as cmd, the platform's primary key", () => {
    expect(specFromEvent(ev({ ctrlKey: true }), false)).toBe("cmd+k");
  });
  test("a modifier alone, or ⇧ alone, is no shortcut yet", () => {
    expect(specFromEvent(ev({ key: "Meta", code: "MetaLeft", metaKey: true }), true)).toBeNull();
    expect(specFromEvent(ev({ shiftKey: true }), true)).toBeNull();
    expect(specFromEvent(ev({}), true)).toBeNull();
  });
});

describe("searchChordParts (the cheat sheet's pills)", () => {
  test("one glyph or word per key, in the platform's order", () => {
    expect(searchChordParts("cmd+k", true)).toEqual(["⌘", "K"]);
    expect(searchChordParts("shift+cmd+f", true)).toEqual(["⇧", "⌘", "F"]);
    expect(searchChordParts("cmd+k", false)).toEqual(["Ctrl", "K"]);
  });
});

// A fake document tree: enough of Document / HTMLIFrameElement for installSearchKey's frame walk.
type Listener = (e: unknown) => void;
// A modal element as the visibility rule reads it.
const fakeModal = (o: { hidden?: boolean; rects?: number; w?: number; h?: number; visibility?: string; inMenu?: boolean } = {}) => ({
  closest: (sel: string) => ((sel === "[hidden]" && o.hidden) || (sel === ".ws-newmenu" && o.inMenu) ? {} : null),
  querySelector: () => null,
  getClientRects: () => ({ length: o.rects ?? 1 }),
  getBoundingClientRect: () => ({ width: o.w ?? 300, height: o.h ?? 200 }),
  ownerDocument: { defaultView: { getComputedStyle: () => ({ visibility: o.visibility ?? "visible" }) } },
});
class FakeDoc {
  listeners: { type: string; fn: Listener; capture: boolean }[] = [];
  frames: FakeFrame[] = [];
  modals: unknown[] = [];
  activeElement: unknown = { tagName: "BODY" };
  set modal(on: boolean) {
    this.modals = on ? [fakeModal()] : [];
  }
  addEventListener(type: string, fn: Listener, capture?: boolean) {
    this.listeners.push({ type, fn, capture: capture === true });
  }
  removeEventListener(type: string, fn: Listener) {
    this.listeners = this.listeners.filter((l) => !(l.type === type && l.fn === fn));
  }
  querySelectorAll(sel: string) {
    return sel === "iframe" ? this.frames : this.modals;
  }
  fire(type: string, e: unknown, capture: boolean) {
    for (const l of this.listeners.filter((x) => x.type === type && x.capture === capture)) l.fn(e);
  }
}
class FakeFrame {
  tagName = "IFRAME";
  constructor(public contentDocument: FakeDoc, public role: string | null = null) {}
  hasAttribute(n: string) {
    return n === "data-ws-role" && this.role !== null;
  }
}
const press = (o: Partial<{ defaultPrevented: boolean; metaKey: boolean }> = {}) => {
  const e = {
    code: "KeyK", key: "k", ctrlKey: false, altKey: false, shiftKey: false, metaKey: true, isComposing: false,
    repeat: false, defaultPrevented: false, ...o,
    preventDefault() { e.defaultPrevented = true; },
    stopPropagation() {},
  };
  return e;
};

describe("installSearchKey reaches nested pages", () => {
  test("a nested page's press goes to `ask` unless the page took it; a host frame and a page's modal are respected", () => {
    const top = new FakeDoc();
    const app = new FakeDoc(); // an app's /render page inside the window
    const deep = new FakeDoc(); // a frame inside that page
    const tab = new FakeDoc(); // a host's own tab frame: listens for itself
    app.frames = [new FakeFrame(deep) as never];
    top.frames = [new FakeFrame(app) as never, new FakeFrame(tab, "tab") as never];
    const g = globalThis as { document?: unknown };
    const saved = g.document;
    g.document = top;
    const asked: boolean[] = [];
    const froms: unknown[] = [];
    const field = { tagName: "INPUT" };
    app.activeElement = field;
    try {
      const off = installSearchKey((_c, blocked, from) => {
        asked.push(blocked);
        froms.push(from);
        return !blocked;
      });
      expect(tab.listeners.length).toBe(0);
      const e1 = press();
      app.fire("keydown", e1, false);
      expect(asked).toEqual([false]);
      expect(e1.defaultPrevented).toBe(true);
      // Where the keyboard was in the page, noted at the press.
      expect(froms[0]).toBe(field);
      deep.fire("keydown", press(), false);
      expect(asked).toEqual([false, false]);
      // The page took it (the markdown editor's ⌘K): not asked.
      app.fire("keydown", press({ defaultPrevented: true }), false);
      expect(asked.length).toBe(2);
      // A modal in the page: asked as blocked, left alone.
      app.modal = true;
      const e2 = press();
      deep.fire("keydown", e2, false);
      expect(asked[2]).toBe(true);
      expect(e2.defaultPrevented).toBe(false);
      // A modal the page keeps hidden for good (the markdown template's `#lightbox`) does not block.
      app.modals = [fakeModal({ hidden: true }), fakeModal({ w: 0, h: 0 })];
      deep.fire("keydown", press(), false);
      expect(asked[3]).toBe(false);
      app.modal = false;
      // A navigation: the frame's new document is attached on its load.
      const next = new FakeDoc();
      const frame = top.frames[0] as unknown as FakeFrame;
      frame.contentDocument = next;
      top.fire("load", { target: frame }, true);
      next.fire("keydown", press(), false);
      expect(asked.length).toBe(5);
      off();
      next.fire("keydown", press(), false);
      expect(asked.length).toBe(5);
    } finally {
      g.document = saved;
    }
  });
});

describe("only a modal on screen blocks the search", () => {
  test("hidden, under a hidden ancestor, display:none, zero-size or visibility:hidden: not showing", () => {
    expect(modalShowing(fakeModal() as never)).toBe(true);
    expect(modalShowing(fakeModal({ hidden: true }) as never)).toBe(false);
    expect(modalShowing(fakeModal({ rects: 0 }) as never)).toBe(false);
    expect(modalShowing(fakeModal({ w: 0, h: 0 }) as never)).toBe(false);
    expect(modalShowing(fakeModal({ w: 300, h: 0 }) as never)).toBe(false);
    expect(modalShowing(fakeModal({ visibility: "hidden" }) as never)).toBe(false);
  });
  test("modalUpIn: any one showing", () => {
    const doc = new FakeDoc();
    doc.modals = [fakeModal({ hidden: true })];
    expect(modalUpIn(doc as never)).toBe(false);
    doc.modals.push(fakeModal());
    expect(modalUpIn(doc as never)).toBe(true);
  });
});

describe("the recorder refuses what the server would", () => {
  test("a key outside the server's set (a numpad digit) is no shortcut, and says so", () => {
    expect(parseSearchSpec("cmd+numpad1")).toBeNull();
    expect(specFromEvent(ev({ ctrlKey: true, code: "Numpad1", key: "1" }), false)).toBeNull();
    expect(searchKeyRefusal(ev({ ctrlKey: true, code: "Numpad1", key: "1" }), false)).toBe("key");
    expect(searchKeyRefusal(ev({ shiftKey: true }), true)).toBe("modifier");
    expect(searchKeyRefusal(ev({ metaKey: true }), true)).toBeNull();
    expect(searchKeyRefusal(ev({ key: "Meta", code: "MetaLeft", metaKey: true }), true)).toBeNull();
    expect(specFromEvent(ev({ metaKey: true, code: "Backquote", key: "`" }), true)).toBe("cmd+backquote");
  });
});

describe("overlapping prefs reads", () => {
  test("only the read started last lands: an older GET answering late does not put an older key back", async () => {
    resetSearchKeyForTests();
    let older!: (p: unknown) => void;
    let newer!: (p: unknown) => void;
    applySearchHotkeyRead(new Promise((r) => (older = r)) as never);
    applySearchHotkeyRead(new Promise((r) => (newer = r)) as never);
    newer({ search: { hotkey: "shift+cmd+f" } });
    await Promise.resolve();
    older({ search: { hotkey: "cmd+k" } });
    await new Promise((r) => setTimeout(r, 0));
    expect(searchHotkey()).toBe("shift+cmd+f");
    resetSearchKeyForTests();
  });
});

describe("modalUpIn(doc, except)", () => {
  test("the + menu does not count when excepted; anything else showing does", () => {
    const doc = new FakeDoc();
    doc.modals = [fakeModal({ inMenu: true })];
    expect(modalUpIn(doc as never)).toBe(true);
    expect(modalUpIn(doc as never, ".ws-newmenu")).toBe(false);
    doc.modals.push(fakeModal()); // a Tasks dialog up meanwhile
    expect(modalUpIn(doc as never, ".ws-newmenu")).toBe(true);
  });
});
