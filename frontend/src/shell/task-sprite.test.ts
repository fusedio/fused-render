// The task icon sprite, inlined at boot (task-sprite.ts): the read, the
// inline, the fallback to the file, and the bound a waiter (the Claude rail's
// rings) is held by. No real DOM here — a DOMParser and a document are stood
// in for exactly as far as the module touches them.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  TASK_ICON_SPRITE,
  TASK_SPRITE_WAIT_MS,
  inlineSprite,
  loadTaskSprite,
  resetTaskSpriteForTests,
  taskSpriteInline,
  taskSpriteSettled,
} from "./task-sprite";
import { taskIconHref } from "./task-icons";

const g = globalThis as Record<string, unknown>;
const saved: Record<string, unknown> = {};
const KEYS = ["DOMParser", "fetch", "document"] as const;

/** A parsed document as DOMParser answers, as much of it as inlineSprite reads. */
function parsed(o: { root?: string; error?: boolean; symbols?: boolean } = {}) {
  const root = {
    nodeName: o.root ?? "svg",
    querySelector: (sel: string) => (sel === "symbol" && o.symbols !== false ? {} : null),
  };
  return {
    documentElement: root,
    getElementsByTagName: (tag: string) => (tag === "parsererror" && o.error ? [{}] : []),
  };
}

function stubParser(doc: ReturnType<typeof parsed>) {
  g.DOMParser = class {
    parseFromString() {
      return doc;
    }
  };
}

/** A document that records what was appended to its body. */
function fakeDoc() {
  const appended: Array<{ attrs: Record<string, string>; style: { cssText: string } }> = [];
  const doc = {
    body: {
      appendChild(n: (typeof appended)[number]) {
        appended.push(n);
        return n;
      },
    },
    documentElement: null,
    importNode() {
      const attrs: Record<string, string> = {};
      return { attrs, style: { cssText: "" }, setAttribute: (k: string, v: string) => (attrs[k] = v) };
    },
  };
  return { doc, appended };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  for (const k of KEYS) saved[k] = g[k];
  resetTaskSpriteForTests();
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete g[k];
    else g[k] = saved[k];
  }
  resetTaskSpriteForTests();
});

describe("inlineSprite", () => {
  test("appends the sprite's svg to the body, hidden but rendered", () => {
    stubParser(parsed());
    const { doc, appended } = fakeDoc();
    expect(inlineSprite("<svg/>", doc as unknown as Document)).toBe(true);
    expect(appended).toHaveLength(1);
    expect(appended[0].attrs["aria-hidden"]).toBe("true");
    expect(appended[0].attrs["data-task-sprite"]).toBe("");
    // 0×0, never display:none (a symbol's clip path must still resolve).
    expect(appended[0].style.cssText).toContain("width:0");
    expect(appended[0].style.cssText).not.toContain("display");
  });

  test("anything but the sprite is refused and nothing is appended", () => {
    for (const bad of [parsed({ error: true }), parsed({ root: "html" }), parsed({ symbols: false })]) {
      stubParser(bad);
      const { doc, appended } = fakeDoc();
      expect(inlineSprite("x", doc as unknown as Document)).toBe(false);
      expect(appended).toHaveLength(0);
    }
  });
});

describe("loadTaskSprite", () => {
  test("no DOMParser (a test runtime): settled at once, faces read from the file", () => {
    delete g.DOMParser;
    loadTaskSprite();
    expect(taskSpriteSettled()).toBe(true);
    expect(taskSpriteInline()).toBe(false);
    expect(taskIconHref(0)).toBe(`${TASK_ICON_SPRITE}#ti-ant`);
  });

  test("read and inlined: faces become local references, the waiters go", async () => {
    stubParser(parsed());
    const { doc, appended } = fakeDoc();
    g.document = doc;
    const asked: string[] = [];
    g.fetch = (url: string) => {
      asked.push(url);
      return Promise.resolve({ ok: true, text: () => Promise.resolve("<svg/>") });
    };
    loadTaskSprite();
    loadTaskSprite(); // once per document
    expect(taskSpriteSettled()).toBe(false);
    await flush();
    await flush();
    expect(asked).toEqual([TASK_ICON_SPRITE]);
    expect(appended).toHaveLength(1);
    expect(taskSpriteInline()).toBe(true);
    expect(taskSpriteSettled()).toBe(true);
    expect(taskIconHref(0)).toBe("#ti-ant");
    expect(taskIconHref(null)).toBe(null);
  });

  test("a failed read settles on the file, never on missing faces", async () => {
    stubParser(parsed());
    g.document = fakeDoc().doc;
    g.fetch = () => Promise.resolve({ ok: false, status: 503, text: () => Promise.resolve("") });
    loadTaskSprite();
    await flush();
    await flush();
    expect(taskSpriteSettled()).toBe(true);
    expect(taskSpriteInline()).toBe(false);
    expect(taskIconHref(0)).toBe(`${TASK_ICON_SPRITE}#ti-ant`);
  });

  test("a read that never answers releases the waiters at the bound", async () => {
    stubParser(parsed());
    g.document = fakeDoc().doc;
    g.fetch = () => new Promise(() => {});
    loadTaskSprite();
    expect(taskSpriteSettled()).toBe(false);
    await new Promise((r) => setTimeout(r, TASK_SPRITE_WAIT_MS + 50));
    expect(taskSpriteSettled()).toBe(true);
    expect(taskSpriteInline()).toBe(false);
  });
});
