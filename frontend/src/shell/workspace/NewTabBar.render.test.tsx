// A new tab's path bar (NewTabBar.tsx; D1618), DRIVEN: what leaves the page
// and what stays on it is a SEQUENCE — a word typed, a path typed and then
// cleared, an address pasted and Enter pressed before the field's own check
// has asked — so it is run through real React rather than read off the source.
//
// The harness and its fetch stub are FileSearchField.render.test.tsx's (why a
// stub on `globalThis.fetch` and not a module mock is written there).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { createElement, createRef } from "react";
import { Clock, Deferred } from "@apps/explorer/listing/hook-harness";
import { resetFolderChrome } from "@apps/explorer/listing/folder-chrome";
import { resetSearchSlot } from "@apps/explorer/search-slot";
import { resetHome } from "@apps/explorer/listing/home-path";
import { carryingTyping, resetTypingCarry } from "@apps/explorer/listing/typing-carry";

const HOME = "/home/me";
const realFetch = globalThis.fetch;

/** What `/api/fs/stat` answers per path; a path not listed is not there. */
let onDisk: Record<string, boolean>;
let statAsked: string[];
/** Set: every stat answer waits for it (an answer that comes back late). */
let statGate: Deferred<void> | null;

function fakeFetch(url: string | URL): Promise<Response> {
  const u = String(url);
  if (u.startsWith("/api/fs/stat?")) {
    const path = new URLSearchParams(u.slice(u.indexOf("?") + 1)).get("path") ?? "";
    statAsked.push(path);
    const answer = () =>
      path in onDisk
        ? new Response(JSON.stringify({ path, is_dir: onDisk[path] }), { status: 200 })
        : new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    return statGate ? statGate.promise.then(answer) : Promise.resolve(answer());
  }
  // Everything else the field could ask (completions, prefs, the index) is
  // answered "not there": each hook behind them reads a rejection as no
  // answer yet, which is all these tests need of them.
  return Promise.resolve(new Response(JSON.stringify({ error: "unexpected" }), { status: 404 }));
}

(globalThis as Record<string, unknown>).location = { pathname: "/new-tab", search: "" };

const { NewTabBar } = await import("./NewTabBar");
const { registerLeaveGuard } = await import("@platform/lib/router");

const clock = new Clock();
const mounted: ReactTestRenderer[] = [];
let pushed: string[];

beforeEach(() => {
  onDisk = {};
  statAsked = [];
  statGate = null;
  pushed = [];
  resetHome();
  globalThis.fetch = fakeFetch as typeof fetch;
  clock.install();
  (globalThis as Record<string, unknown>).location = { pathname: "/new-tab", search: "" };
  (globalThis as unknown as { window: Record<string, unknown> }).window.dispatchEvent = () => true;
  (globalThis as Record<string, unknown>).history = {
    state: null,
    replaceState: () => {},
    pushState: (_state: unknown, _title: string, url: string) => {
      pushed.push(url);
    },
  };
  (globalThis as Record<string, unknown>).document = {
    addEventListener: () => {},
    removeEventListener: () => {},
  };
});

afterEach(() => {
  while (mounted.length) {
    const renderer = mounted.pop()!;
    act(() => renderer.unmount());
  }
  globalThis.fetch = realFetch;
  clock.restore();
  delete (globalThis as Record<string, unknown>).history;
  delete (globalThis as Record<string, unknown>).document;
  resetFolderChrome();
  resetSearchSlot();
  resetHome();
  resetTypingCarry();
});

type Node = { type?: string; props?: Record<string, unknown>; children?: unknown[] };

function findAll(renderer: ReactTestRenderer, pick: (n: Node) => boolean): Node[] {
  const json = renderer.toJSON();
  const nodes = Array.isArray(json) ? json : json ? [json] : [];
  const out: Node[] = [];
  const walk = (n: unknown): void => {
    if (n === null || typeof n !== "object") return;
    const el = n as Node;
    if (pick(el)) out.push(el);
    for (const child of el.children ?? []) walk(child);
  };
  for (const n of nodes) walk(n);
  return out;
}

const hasClass = (n: Node, name: string) =>
  typeof n.props?.className === "string" && n.props.className.split(/\s+/).includes(name);

function searchInput(renderer: ReactTestRenderer): Node {
  const [input] = findAll(renderer, (n) => n.type === "input" && hasClass(n, "listing-search-input"));
  if (!input) throw new Error("no listing-search-input found");
  return input;
}

async function flush(fn: () => void = () => {}): Promise<void> {
  await act(async () => {
    fn();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function mount(onLeaveDown: () => boolean = () => false): ReactTestRenderer {
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(createElement(NewTabBar, { home: HOME, inputRef: createRef<HTMLInputElement>(), onLeaveDown }));
  });
  mounted.push(renderer);
  return renderer;
}

async function type(renderer: ReactTestRenderer, value: string): Promise<void> {
  await flush(() => {
    (searchInput(renderer).props!.onChange as (e: unknown) => void)({ target: { value } });
  });
}

function key(renderer: ReactTestRenderer, k: string, extra: Record<string, unknown> = {}): { prevented: boolean } {
  const e = {
    ...extra,
    key: k,
    prevented: false,
    altKey: false,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    defaultPrevented: false,
    preventDefault() {
      this.prevented = true;
    },
    stopPropagation() {},
  };
  act(() => {
    (searchInput(renderer).props!.onKeyDown as (e: unknown) => void)(e);
  });
  return e;
}

describe("a new tab's bar at rest", () => {
  test("is the explorer's bar with an empty box: a hint, no crumbs, no star, nothing asked", async () => {
    const renderer = mount();
    await flush();
    const [bar] = findAll(renderer, (n) => n.props?.id === "breadcrumb");
    expect(bar).toBeDefined();
    expect(findAll(renderer, (n) => hasClass(n, "is-bare")).length).toBe(1);
    const input = searchInput(renderer);
    expect(input.props!.value).toBe("");
    expect(String(input.props!.placeholder)).toContain("paste a path");
    expect(input.props!["aria-label"] ?? "Search").not.toContain("this folder");
    expect(findAll(renderer, (n) => hasClass(n, "path-crumb")).length).toBe(0);
    expect(pushed).toEqual([]);
    expect(statAsked).toEqual([]);
  });
});

describe("what leaves a new tab's bar", () => {
  test("a word is a search: the tab goes to the home folder with the query attached, once", async () => {
    const renderer = mount();
    await type(renderer, "ro");
    expect(pushed).toEqual(["/explorer/view/home/me?q=ro"]);
    // Typing goes on in the folder's own box; this bar hands off one time.
    await type(renderer, "road");
    expect(pushed.length).toBe(1);
  });

  test("one letter is not a search yet", async () => {
    const renderer = mount();
    await type(renderer, "r");
    expect(pushed).toEqual([]);
  });

  test("a path being typed stays on the page", async () => {
    const renderer = mount();
    await type(renderer, "~/Pro");
    await type(renderer, "/tm");
    expect(pushed).toEqual([]);
  });

  test("a typed path cleared again stays on the page (the live and deferred text disagree for a render)", async () => {
    const renderer = mount();
    await type(renderer, "~/Pro");
    await type(renderer, "");
    clock.advance(1000);
    await flush();
    expect(searchInput(renderer).props!.value).toBe("");
    expect(pushed).toEqual([]);
  });
});

describe("a Back to the new tab page while a hand-off is in flight", () => {
  test("the bar drawn anew ends it: its empty box is not the field that text was for", async () => {
    const first = mount();
    await type(first, "ro");
    expect(pushed.length).toBe(1);
    expect(carryingTyping({})).toBe(true);
    const again = mount();
    await flush();
    expect(carryingTyping({})).toBe(false);
    expect(searchInput(again).props!.value).toBe("");
  });
});

describe("an IME's text in the making", () => {
  test("does not take the tab away; the composition's end does", async () => {
    const renderer = mount();
    const [bar] = findAll(renderer, (n) => n.props?.id === "breadcrumb");
    await flush(() => (bar.props!.onCompositionStart as () => void)());
    await type(renderer, "ro");
    await type(renderer, "road");
    expect(pushed).toEqual([]);
    await flush(() => {
      const [now] = findAll(renderer, (n) => n.props?.id === "breadcrumb");
      (now.props!.onCompositionEnd as () => void)();
    });
    expect(pushed).toEqual(["/explorer/view/home/me?q=road"]);
  });
});

describe("Escape in a new tab's bar", () => {
  test("empties the box and stays on the page", async () => {
    const renderer = mount();
    await type(renderer, "~/Pro");
    const e = key(renderer, "Escape");
    await flush();
    expect(e.prevented).toBe(true);
    expect(searchInput(renderer).props!.value).toBe("");
    expect(pushed).toEqual([]);
  });
});

describe("a hop that did not go", () => {
  test("re-arms once the box is emptied, so the next search still leaves", async () => {
    let allow = false;
    const off = registerLeaveGuard(() => allow);
    try {
      const renderer = mount();
      await type(renderer, "ro");
      await flush();
      await flush();
      expect(pushed).toEqual([]);
      // Typing on in the same text asks nothing more.
      await type(renderer, "road");
      await flush();
      expect(pushed).toEqual([]);
      await type(renderer, "");
      allow = true;
      await type(renderer, "ab");
      await flush();
      await flush();
      expect(pushed).toEqual(["/explorer/view/home/me?q=ab"]);
    } finally {
      off();
    }
  });
});

describe("Enter on a pasted address", () => {
  test("pressed at once opens the folder, ahead of the field's debounced check", async () => {
    onDisk = { "/tmp/data": true };
    const renderer = mount();
    await type(renderer, "/tmp/data");
    const e = key(renderer, "Enter");
    await flush();
    expect(e.prevented).toBe(true);
    expect(statAsked).toEqual(["/tmp/data"]);
    expect(pushed).toEqual(["/explorer/view/tmp/data"]);
  });

  test("a name with a space in it opens too, though it reads as a search pattern", async () => {
    onDisk = { "/tmp/my folder": true };
    const renderer = mount();
    await type(renderer, "/tmp/my folder");
    const e = key(renderer, "Enter");
    await flush();
    expect(e.prevented).toBe(true);
    expect(statAsked).toEqual(["/tmp/my folder"]);
    expect(pushed).toEqual(["/explorer/view/tmp/my%20folder"]);
  });

  test("a path with a space in it under the home folder waits for Enter: no search hop while it is typed", async () => {
    onDisk = { [HOME + "/my folder"]: true };
    const renderer = mount();
    await type(renderer, "~/my folder");
    await flush();
    expect(pushed).toEqual([]);
    key(renderer, "Enter");
    await flush();
    expect(pushed).toEqual(["/explorer/view/home/me/my%20folder"]);
  });

  test("an IME's confirming Enter is the IME's: nothing asked, nothing opened", async () => {
    onDisk = { "/tmp/data": true };
    const renderer = mount();
    await type(renderer, "/tmp/data");
    const e = key(renderer, "Enter", { nativeEvent: { isComposing: true } });
    await flush();
    expect(e.prevented).toBe(false);
    expect(statAsked).toEqual([]);
    expect(pushed).toEqual([]);
  });

  test("an IME's Escape closes the IME's list, not the box: the text stays", async () => {
    const renderer = mount();
    await type(renderer, "/tmp/data");
    const e = key(renderer, "Escape", { keyCode: 229 });
    await flush();
    expect(e.prevented).toBe(false);
    expect(searchInput(renderer).props!.value).toBe("/tmp/data");
  });

  test("a file under ~ opens as a file", async () => {
    onDisk = { [HOME + "/notes/plan.md"]: false };
    const renderer = mount();
    await type(renderer, "~/notes/plan.md");
    key(renderer, "Enter");
    await flush();
    expect(pushed).toEqual(["/explorer/view/home/me/notes/plan.md"]);
  });

  test("a path that is not there stays in the box, on the page", async () => {
    const renderer = mount();
    await type(renderer, "~/nope/x.txt");
    key(renderer, "Enter");
    await flush();
    expect(searchInput(renderer).props!.value).toBe("~/nope/x.txt");
    expect(pushed).toEqual([]);
  });
});

describe("an answer to that Enter that comes back late", () => {
  async function pasteAndEnter(): Promise<ReactTestRenderer> {
    onDisk = { "/tmp/data": true };
    statGate = new Deferred<void>();
    const renderer = mount();
    await type(renderer, "/tmp/data");
    key(renderer, "Enter");
    return renderer;
  }

  test("opens the folder when nothing changed meanwhile", async () => {
    await pasteAndEnter();
    expect(pushed).toEqual([]);
    await flush(() => statGate!.resolve());
    expect(pushed).toEqual(["/explorer/view/tmp/data"]);
  });

  test("opens nothing once the text was typed on", async () => {
    const renderer = await pasteAndEnter();
    await type(renderer, "/tmp/dat");
    await flush(() => statGate!.resolve());
    expect(pushed).toEqual([]);
  });

  test("opens nothing once the box was emptied", async () => {
    const renderer = await pasteAndEnter();
    key(renderer, "Escape");
    await flush(() => statGate!.resolve());
    expect(pushed).toEqual([]);
  });

  test("opens nothing once the box was emptied and the same text put back: that is a new entry, and it waits for its own Enter", async () => {
    const renderer = await pasteAndEnter();
    key(renderer, "Escape");
    await type(renderer, "/tmp/data");
    await flush(() => statGate!.resolve());
    expect(pushed).toEqual([]);
  });

  test("opens nothing once the page is gone", async () => {
    const renderer = await pasteAndEnter();
    act(() => renderer.unmount());
    mounted.pop();
    await flush(() => statGate!.resolve());
    expect(pushed).toEqual([]);
  });

  test("a second Enter while the first is out asks once and hops once", async () => {
    const renderer = await pasteAndEnter();
    const second = key(renderer, "Enter");
    expect(second.prevented).toBe(true);
    await flush(() => statGate!.resolve());
    expect(statAsked).toEqual(["/tmp/data"]);
    expect(pushed).toEqual(["/explorer/view/tmp/data"]);
  });
});

describe("↓ in the empty box", () => {
  function barKeyDown(renderer: ReactTestRenderer, e: Record<string, unknown>): void {
    const [bar] = findAll(renderer, (n) => n.props?.id === "breadcrumb");
    act(() => {
      (bar.props!.onKeyDown as (e: unknown) => void)(e);
    });
  }

  test("hands the keyboard to the page only while nothing is typed", async () => {
    let asked = 0;
    const renderer = mount(() => {
      asked += 1;
      return true;
    });
    await flush();
    // The wrapper reads the event's target against the field's input; with no
    // DOM both are null, which is the "it is the input" case here.
    const down = () => ({
      key: "ArrowDown",
      target: null,
      defaultPrevented: false,
      altKey: false,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      prevented: false,
      preventDefault() {
        this.prevented = true;
      },
    });
    const first = down();
    barKeyDown(renderer, first);
    expect(asked).toBe(1);
    expect(first.prevented).toBe(true);

    await type(renderer, "~/Pro");
    barKeyDown(renderer, down());
    expect(asked).toBe(1);
  });
});
