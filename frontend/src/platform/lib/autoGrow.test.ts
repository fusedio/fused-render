// useAutoGrow's width road: a ResizeObserver delivery that the last grow
// PROVES harmless is not measured again (a panel edge being dragged delivers
// one per pointer move, and each grow is two forced layouts of the document).
// The proof (`canSkipRegrow`) is about widening a box whose text did not
// overflow its own auto height; everything else still grows, as before.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterEach, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { createElement } from "react";

const { canSkipRegrow, useAutoGrow, wrapStyleKey } = await import("./autoGrow");
type GrowFit = NonNullable<Parameters<typeof canSkipRegrow>[0]>;

const fit = (over: Partial<GrowFit> = {}): GrowFit => ({
  value: "hello",
  placeholder: "Ask Claude…",
  style: "S",
  width: 300,
  settled: true,
  ...over,
});
const now = (width: number, over: Partial<{ value: string; placeholder: string; style: string }> = {}) => ({
  value: over.value ?? "hello",
  placeholder: over.placeholder ?? "Ask Claude…",
  width,
  style: () => over.style ?? "S",
});

test("a settled box getting a whole pixel wider, same text and style, needs no grow", () => {
  expect(canSkipRegrow(fit(), now(301))).toBe(true);
  expect(canSkipRegrow(fit(), now(640))).toBe(true);
});

test("anything the proof does not cover grows", () => {
  // Narrower, the same snapped width, or less than a pixel past it: the
  // snapped `offsetWidth` may sit up to a pixel under the true width.
  expect(canSkipRegrow(fit(), now(299))).toBe(false);
  expect(canSkipRegrow(fit(), now(300))).toBe(false);
  expect(canSkipRegrow(fit(), now(300.6))).toBe(false);
  // Text that overflowed its auto height: wider can mean fewer lines.
  expect(canSkipRegrow(fit({ settled: false }), now(400))).toBe(false);
  // A different value, placeholder or wrapping style than the grow measured.
  expect(canSkipRegrow(fit(), now(400, { value: "hello there" }))).toBe(false);
  expect(canSkipRegrow(fit(), now(400, { placeholder: "Reply to Claude…" }))).toBe(false);
  expect(canSkipRegrow(fit(), now(400, { style: "T" }))).toBe(false);
  // Nothing measured yet (or a web font forgot it).
  expect(canSkipRegrow(null, now(400))).toBe(false);
});

test("the style is only read once the cheap checks pass", () => {
  let reads = 0;
  const probe = (width: number) => ({
    ...now(width),
    style: () => {
      reads += 1;
      return "S";
    },
  });
  canSkipRegrow(fit(), probe(200));
  canSkipRegrow(fit({ settled: false }), probe(400));
  expect(reads).toBe(0);
  canSkipRegrow(fit(), probe(400));
  expect(reads).toBe(1);
});

test("wrapStyleKey moves with every input to a wrap, including rows", () => {
  const base = { fontSize: "14px", paddingLeft: "2px", lineHeight: "21px" } as unknown as CSSStyleDeclaration;
  const k = wrapStyleKey(base, 1);
  expect(wrapStyleKey({ ...base } as CSSStyleDeclaration, 1)).toBe(k);
  expect(wrapStyleKey({ ...base, fontSize: "15px" } as unknown as CSSStyleDeclaration, 1)).not.toBe(k);
  expect(wrapStyleKey({ ...base, paddingLeft: "40px" } as unknown as CSSStyleDeclaration, 1)).not.toBe(k);
  expect(wrapStyleKey(base, 2)).not.toBe(k);
});

// ---- the hook, against a stub box -------------------------------------------

const mounted: ReactTestRenderer[] = [];
const undo: Array<() => void> = [];
afterEach(() => {
  for (const r of mounted.splice(0)) act(() => r.unmount());
  for (const u of undo.splice(0)) u();
});

/** A textarea stand-in whose `scrollHeight` counts the grows that measured,
 *  and a ResizeObserver the test fires with a border-box entry. */
function mountBox(opts: { value: string; width: number; content: number; auto: number }) {
  const G = globalThis as Record<string, unknown>;
  const realCS = G.getComputedStyle;
  const realRO = G.ResizeObserver;
  let measures = 0;
  const node = {
    value: opts.value,
    placeholder: "Ask Claude…",
    rows: 1,
    style: {} as Record<string, string>,
    offsetWidth: opts.width,
    clientWidth: opts.width,
    clientHeight: opts.auto,
    content: opts.content,
    parentElement: null,
    ownerDocument: undefined,
    get scrollHeight() {
      measures += 1;
      return this.content;
    },
  };
  const style = {
    lineHeight: "21px",
    fontSize: "14px",
    paddingTop: "2px",
    paddingBottom: "6px",
    borderTopWidth: "0px",
    borderBottomWidth: "0px",
  };
  G.getComputedStyle = () => style;
  const subs: Array<(entries?: unknown[]) => void> = [];
  G.ResizeObserver = class {
    constructor(private cb: (entries?: unknown[]) => void) {}
    observe() {
      subs.push(this.cb);
    }
    disconnect() {
      const i = subs.indexOf(this.cb);
      if (i >= 0) subs.splice(i, 1);
    }
  };
  undo.push(() => {
    if (realCS === undefined) delete G.getComputedStyle;
    else G.getComputedStyle = realCS;
    if (realRO === undefined) delete G.ResizeObserver;
    else G.ResizeObserver = realRO;
  });
  function Probe({ value }: { value: string }) {
    const { ref } = useAutoGrow(value);
    return createElement("textarea", { ref, value, readOnly: true });
  }
  let r!: ReactTestRenderer;
  act(() => {
    r = create(createElement(Probe, { value: opts.value }), {
      createNodeMock: () => node,
    });
  });
  mounted.push(r);
  return {
    node,
    measures: () => measures,
    /** The observer reporting a border box `width` wide (the stub's snapped
     *  widths follow it, as a laid-out box's would). */
    resize(width: number) {
      node.offsetWidth = Math.round(width);
      node.clientWidth = Math.round(width);
      act(() => {
        for (const cb of subs.slice()) cb([{ borderBoxSize: [{ inlineSize: width, blockSize: 0 }] }]);
      });
    },
  };
}

test("the observer's hello at the measured width is not a resize", () => {
  const b = mountBox({ value: "hello", width: 300, content: 29, auto: 29 });
  expect(b.measures()).toBe(1); // the layout effect's grow
  b.resize(300);
  expect(b.measures()).toBe(1);
});

test("a one-line draft getting wider is not re-measured; getting narrower is", () => {
  const b = mountBox({ value: "hello", width: 300, content: 29, auto: 29 });
  b.resize(300);
  b.resize(340);
  b.resize(380.5);
  expect(b.measures()).toBe(1);
  // Back down, but still wider than the width the grow measured at: the
  // proof is against THAT width, not the last one reported.
  b.resize(320);
  expect(b.measures()).toBe(1);
  // Narrower than the measured width: the text may wrap, so it is measured.
  b.resize(280);
  expect(b.measures()).toBe(2);
  // That grow is the new proof: wider than IT is free again.
  b.resize(290);
  expect(b.measures()).toBe(2);
});

test("a draft that overflowed its auto height is measured on every width change", () => {
  const b = mountBox({ value: "a long draft", width: 300, content: 71, auto: 29 });
  b.resize(300);
  b.resize(340);
  b.resize(380);
  expect(b.measures()).toBe(3);
  // The same width twice is still no change at all.
  b.resize(380);
  expect(b.measures()).toBe(3);
});
