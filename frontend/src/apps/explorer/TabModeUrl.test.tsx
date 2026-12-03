// A tab's URL says what it shows, and the host's ask to switch a tab's mode
// (SPEC §56 WS-25, WS-46; D1551). TabModeUrl is mounted by Preview in a
// workspace TAB only (`IN_TAB`); the host's question and the URL write are
// its props here, the tab's stand-ins.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

const { WS_SWITCH_MODE_EVENT } = await import("@platform/lib/workspace-bridge");
const { TabModeUrl } = await import("./TabModeUrl");
type Props = import("./TabModeUrl").TabModeUrlProps;

const realLocation = globalThis.location;
const w = window as unknown as { addEventListener: unknown; removeEventListener: unknown };
const realAdd = w.addEventListener;
const realRemove = w.removeEventListener;
let bus: EventTarget;
beforeEach(() => {
  bus = new EventTarget();
  w.addEventListener = bus.addEventListener.bind(bus);
  w.removeEventListener = bus.removeEventListener.bind(bus);
});
afterEach(() => {
  (globalThis as { location: unknown }).location = realLocation;
  w.addEventListener = realAdd;
  w.removeEventListener = realRemove;
});

const at = (search: string) => {
  (globalThis as { location: unknown }).location = { ...realLocation, pathname: "/explorer/view/p/notes.md", search };
};

function mount(p: Partial<Props>) {
  const wrote: string[] = [];
  const asked: [string, string, string | undefined][] = [];
  const props: Props = {
    settled: true,
    known: "markdown,code,reader,structure,log_studio",
    active: "markdown",
    defaultMode: "markdown",
    onSwitch: () => "drop",
    ask: (url, d, how) => (asked.push([url, d, how]), false),
    replace: (url) => wrote.push(url),
    ...p,
  };
  let r!: ReactTestRenderer;
  act(() => {
    r = create(createElement(TabModeUrl, props));
  });
  return { r, wrote, asked, props };
}

describe("the URL once settled", () => {
  test("a stale `_mode` goes when settled; not while pending, not on a failed probe (settled false)", () => {
    at("?_mode=bogus&x=1");
    const pending = mount({ settled: false });
    expect(pending.wrote).toEqual([]);
    // The verdict lands (or a failed probe is retried and answers).
    act(() => pending.r.update(createElement(TabModeUrl, { ...pending.props, settled: true })));
    expect(pending.wrote).toEqual(["/explorer/view/p/notes.md?x=1"]);
    act(() => pending.r.unmount());
  });
  test("a denied Git goes; the host is asked whether that lands on another tab's page", () => {
    at("?_mode=git");
    const m = mount({ known: "markdown,code" });
    expect(m.asked).toEqual([["/explorer/view/p/notes.md", "markdown", "settle"]]);
    expect(m.wrote).toEqual(["/explorer/view/p/notes.md"]);
    act(() => m.r.unmount());
  });
  test("…and when it does, the host takes it (this tab closes): nothing is written", () => {
    at("?_mode=git&view=markdown");
    const m = mount({ known: "markdown", ask: () => true });
    expect(m.wrote).toEqual([]);
    act(() => m.r.unmount());
  });
  test("`view` stays under Structure and Log Studio, goes under Markdown", () => {
    at("?_mode=structure&view=metadata");
    const s = mount({ active: "structure" });
    expect(s.wrote).toEqual([]);
    act(() => s.r.unmount());
    at("?_mode=log_studio&view=patterns");
    const l = mount({ active: "log_studio" });
    expect(l.wrote).toEqual([]);
    act(() => l.r.unmount());
    at("?view=markdown");
    const md = mount({});
    expect(md.wrote).toEqual(["/explorer/view/p/notes.md"]);
    act(() => md.r.unmount());
  });
  test("an app's own `view` stays, in its own mode and in Code (D1574)", () => {
    const app = { known: "_render,code,reader", active: "_render", defaultMode: "_render" };
    const atApp = (search: string) => {
      (globalThis as { location: unknown }).location = { ...realLocation, pathname: "/explorer/view/p/app/index.html", search };
    };
    atApp("?view=calendar&date=2026-12-04");
    const a = mount(app);
    expect(a.wrote).toEqual([]);
    act(() => a.r.unmount());
    atApp("?_mode=code&view=calendar");
    const c = mount({ ...app, active: "code" });
    expect(c.wrote).toEqual([]);
    act(() => c.r.unmount());
  });
});

describe("the host's ask to switch this tab's mode", () => {
  const send = (mode: string) => {
    const detail = { mode, taken: false };
    act(() => {
      bus.dispatchEvent(new CustomEvent(WS_SWITCH_MODE_EVENT, { detail }));
    });
    return detail.taken;
  };
  test("taken and run by the page's own switch ('' — its default)", () => {
    at("");
    const ran: string[] = [];
    const m = mount({ onSwitch: (x) => (ran.push(x), "now") });
    expect(send("code")).toBe(true);
    expect(send("")).toBe(true);
    expect(ran).toEqual(["code", "markdown"]);
    act(() => m.r.unmount());
  });
  test("a switch in flight holds it until done; the page's refusal drops it", () => {
    at("");
    let busy = true;
    const ran: string[] = [];
    const m = mount({ onSwitch: (x) => (ran.push(x), busy ? "wait" : "drop") });
    expect(send("code")).toBe(true);
    expect(ran).toEqual(["code"]);
    // The switch ends: the page re-renders, the ask runs again, once.
    busy = false;
    act(() => m.r.update(createElement(TabModeUrl, { ...m.props, onSwitch: (x) => (ran.push(x), "drop") })));
    act(() => m.r.update(createElement(TabModeUrl, { ...m.props, onSwitch: (x) => (ran.push(x), "drop") })));
    expect(ran).toEqual(["code", "code"]);
    act(() => m.r.unmount());
  });
  test("unmounted, nobody takes it (the host falls back to a load)", () => {
    at("");
    const m = mount({});
    act(() => m.r.unmount());
    expect(send("code")).toBe(false);
  });
});
