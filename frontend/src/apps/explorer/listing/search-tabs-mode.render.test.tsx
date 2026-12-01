// The path box in TABS MODE (a workspace tab frame — search-frame.ts): its
// leading glyph is a magnifier BUTTON that opens search empty, and the Search
// button keeps its word but drops the `⌘L` hint. Outside a frame both are
// exactly what they were: an aria-hidden folder/magnifier readout, and
// "Search" + <kbd>.
//
// Same harness as search-button-empty-open.render.test.tsx (FileSearchField
// as the concrete host, a pending config fetch, inert input methods). The box
// node is mocked wide (500px) so `boxWide` holds and the Search button shows
// its word form — the only form that ever carried the <kbd>.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { createElement } from "react";
import { Clock, Deferred } from "@apps/explorer/listing/hook-harness";
import { resetFolderChrome } from "@apps/explorer/listing/folder-chrome";
import { resetSearchSlot } from "@apps/explorer/search-slot";
import { resetHome } from "@apps/explorer/listing/home-path";
import { setSearchInWsFrameForTest } from "@apps/explorer/listing/search-frame";

const realFetch = globalThis.fetch;
const realRO = (globalThis as Record<string, unknown>).ResizeObserver;
let configReply: Deferred<{ home: string }>;

function fakeFetch(url: string | URL): Promise<Response> {
  if (String(url).startsWith("/api/config")) {
    return configReply.promise.then((data) => new Response(JSON.stringify(data), { status: 200 }));
  }
  return Promise.resolve(new Response(JSON.stringify({ error: "unexpected" }), { status: 404 }));
}

(globalThis as Record<string, unknown>).location = { pathname: "/x", search: "" };

const { FileSearchField } = await import("@apps/explorer/FileSearchField");

class NoopObserver {
  observe() {}
  disconnect() {}
}

const clock = new Clock();
const mounted: ReactTestRenderer[] = [];

beforeEach(() => {
  configReply = new Deferred<{ home: string }>();
  resetHome();
  globalThis.fetch = fakeFetch as typeof fetch;
  clock.install();
  (globalThis as unknown as { window: Record<string, unknown> }).window.dispatchEvent = () => true;
  (globalThis as Record<string, unknown>).history = { state: null, replaceState: () => {}, pushState: () => {} };
  (globalThis as Record<string, unknown>).document = { addEventListener: () => {}, removeEventListener: () => {} };
  (globalThis as Record<string, unknown>).ResizeObserver = NoopObserver;
});

afterEach(() => {
  while (mounted.length) {
    const renderer = mounted.pop()!;
    act(() => renderer.unmount());
  }
  setSearchInWsFrameForTest(null);
  globalThis.fetch = realFetch;
  (globalThis as Record<string, unknown>).ResizeObserver = realRO;
  clock.restore();
  delete (globalThis as Record<string, unknown>).history;
  delete (globalThis as Record<string, unknown>).document;
  resetFolderChrome();
  resetSearchSlot();
  resetHome();
});

function mount(inFrame: boolean): ReactTestRenderer {
  setSearchInWsFrameForTest(inFrame);
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(createElement(FileSearchField, { active: true, fsPath: "/home/user/Documents" }), {
      createNodeMock: (element) => {
        if (element.type === "input") return { focus: () => {}, select: () => {}, blur: () => {} };
        const cls = String((element.props as Record<string, unknown>).className ?? "");
        if (cls.startsWith("listing-search-box")) {
          return {
            clientWidth: 500,
            offsetParent: {},
            getBoundingClientRect: () => ({ left: 0, right: 500, width: 500, height: 30 }),
          };
        }
        return null;
      },
    });
  });
  mounted.push(renderer);
  return renderer;
}

const lead = (r: ReactTestRenderer) =>
  r.root.findAll((n) => typeof n.type === "string" && String(n.props.className ?? "").startsWith("listing-search-mode"))[0];
const searchButton = (r: ReactTestRenderer) =>
  r.root.findAll((n) => n.type === "button" && typeof n.props["data-hint"] === "string")[0];
const input = (r: ReactTestRenderer) => r.root.findByProps({ type: "search" });
const kbds = (n: ReactTestInstance) => n.findAll((c) => c.type === "kbd");

describe("outside a workspace frame the box is unchanged", () => {
  test("the leading glyph is an aria-hidden readout, not a control", () => {
    const r = mount(false);
    expect(lead(r).type).toBe("span");
    expect(lead(r).props["aria-hidden"]).toBe("true");
    expect(lead(r).props.onClick).toBeUndefined();
  });

  test("the Search button carries the shortcut hint", () => {
    const r = mount(false);
    expect(kbds(searchButton(r)).length).toBe(1);
    expect(searchButton(r).props["aria-label"]).toMatch(/^Search this folder \((⌘L|Ctrl L)\)$/);
  });
});

describe("in a workspace frame (tabs mode)", () => {
  test("the leading glyph is a search button", () => {
    const r = mount(true);
    expect(lead(r).type).toBe("button");
    expect(lead(r).props["aria-label"]).toBe("Search this folder");
    expect(lead(r).props.className).toContain("listing-search-mode-btn");
  });

  test("clicking it opens search empty, not seeded with the path", () => {
    const r = mount(true);
    const onFocusAtClickTime = input(r).props.onFocus as () => void;
    act(() => {
      lead(r).props.onClick();
      onFocusAtClickTime();
    });
    expect(input(r).props.value).toBe("");
  });

  test("with a query typed, clicking it keeps the query (focus only)", () => {
    const r = mount(true);
    act(() => {
      input(r).props.onChange({ target: { value: "abc" }, currentTarget: { value: "abc" } });
    });
    expect(input(r).props.value).toBe("abc");
    act(() => {
      lead(r).props.onClick();
    });
    expect(input(r).props.value).toBe("abc");
  });

  test("the Search button keeps its word and drops the ⌘L hint", () => {
    const r = mount(true);
    const b = searchButton(r);
    expect(kbds(b).length).toBe(0);
    expect(b.children).toContain("Search");
    expect(b.props["aria-label"]).toBe("Search this folder");
  });
});
