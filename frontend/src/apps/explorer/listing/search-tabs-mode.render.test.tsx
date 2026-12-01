// The path box in TABS MODE (a workspace tab frame — search-frame.ts): its
// leading glyph is a magnifier BUTTON that opens search empty, and the
// trailing Search button is not drawn at all (nor its crumbs reservation).
// Outside a frame both are exactly what they were: an aria-hidden
// folder/magnifier readout, and "Search" + <kbd>. Also the `folder` form of
// FileSearchField (a folder's Git view in a frame) and the predicate that
// mounts it.
//
// Same harness as search-button-empty-open.render.test.tsx (FileSearchField
// as the concrete host, a pending config fetch, inert input methods). The box
// node is mocked wide (500px) so `boxWide` holds and the Search button shows
// its word form — the only form that ever carried the <kbd>.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { createElement } from "react";
import { Clock, Deferred } from "@apps/explorer/listing/hook-harness";
import { folderChromeClaimed, resetFolderChrome } from "@apps/explorer/listing/folder-chrome";
import { resetSearchSlot } from "@apps/explorer/search-slot";
import { resetHome } from "@apps/explorer/listing/home-path";
import { folderViewWearsBox, setSearchInWsFrameForTest } from "@apps/explorer/listing/search-frame";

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

function mount(inFrame: boolean, folder = false): ReactTestRenderer {
  setSearchInWsFrameForTest(inFrame);
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(createElement(FileSearchField, { active: true, fsPath: "/home/user/Documents", folder }), {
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

  test("there is no Search button, in either form, and no reservation for one", () => {
    const r = mount(true);
    expect(searchButton(r)).toBeUndefined();
    expect(r.root.findAll((n) => String(n.props.className ?? "").includes("listing-search-shortcut-hint"))).toEqual([]);
    const box = r.root.findAll((n) => typeof n.type === "string" && String(n.props.className ?? "").startsWith("listing-search-box"))[0];
    expect(box.props.style).toBeUndefined();
    // The leading glyph is the one search control.
    expect(r.root.findAll((n) => n.type === "button" && n.props["aria-label"] === "Search this folder").length).toBe(1);
  });
});

describe("a folder's Git view in a frame wears the box", () => {
  test("only in a frame, only off the listing, only for the bar's owner, never remote", () => {
    const base = { inFrame: true, isDir: true, mode: "git", ownsBar: true, remote: false };
    expect(folderViewWearsBox(base)).toBe(true);
    expect(folderViewWearsBox({ ...base, inFrame: false })).toBe(false);
    expect(folderViewWearsBox({ ...base, mode: "_listing" })).toBe(false);
    expect(folderViewWearsBox({ ...base, isDir: false })).toBe(false);
    expect(folderViewWearsBox({ ...base, ownsBar: false })).toBe(false);
    expect(folderViewWearsBox({ ...base, remote: true })).toBe(false);
  });

  test("the folder form claims the bar while mounted, with the frame box", () => {
    expect(folderChromeClaimed()).toBe(false);
    const r = mount(true, true);
    expect(folderChromeClaimed()).toBe(true);
    expect(lead(r).type).toBe("button");
    expect(searchButton(r)).toBeUndefined();
    act(() => r.unmount());
    mounted.pop();
    expect(folderChromeClaimed()).toBe(false);
  });
});
