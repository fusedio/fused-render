// The attached-rail-windows flag (rail-attach-flag): not answered until the
// prefs read says so (rendered as off), off on an absent field (an older
// server), a publish beats a slower in-flight read, and every change is
// mirrored onto <html data-rail-attach>.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
// The shim's <html> is shared by every suite in the process: the attribute
// methods it lacks are lent to it here and taken back after, never the
// element itself swapped (it carries `classList` other suites need).
type Html = { toggleAttribute?: unknown; hasAttribute?: unknown };
const doc = (globalThis as unknown as { document: { documentElement?: Html } }).document;
const hadHtml = doc.documentElement !== undefined;
const html: Html = doc.documentElement ?? (doc.documentElement = {});
const own = { toggleAttribute: html.toggleAttribute, hasAttribute: html.hasAttribute };
const attrs = new Set<string>();
html.toggleAttribute = (n: string, on: boolean) => void (on ? attrs.add(n) : attrs.delete(n));
html.hasAttribute = (n: string) => attrs.has(n);
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
afterAll(() => {
  if (!hadHtml) {
    delete doc.documentElement;
    return;
  }
  html.toggleAttribute = own.toggleAttribute;
  html.hasAttribute = own.hasAttribute;
});
import { act, create, type ReactTestRenderer } from "react-test-renderer";

const { useRailAttach, useRailAttachAnswer, publishRailAttach, railAttachNow, resetRailAttachFlagForTests } =
  await import("./rail-attach-flag");

let answer: () => Promise<unknown> = async () => ({});
const realFetch = globalThis.fetch;
beforeEach(() => {
  resetRailAttachFlagForTests();
  (globalThis as { fetch: unknown }).fetch = async () => {
    const body = await answer();
    return { ok: true, json: async () => body } as unknown as Response;
  };
});
const mounted: ReactTestRenderer[] = [];
afterEach(() => {
  for (const r of mounted.splice(0)) act(() => r.unmount());
  resetRailAttachFlagForTests();
  (globalThis as { fetch: unknown }).fetch = realFetch;
});

async function probe() {
  const seen: { known: boolean | null; on: boolean }[] = [];
  function Probe() {
    seen.push({ known: useRailAttachAnswer(), on: useRailAttach() });
    return null;
  }
  let r!: ReactTestRenderer;
  await act(async () => {
    r = create(<Probe />);
  });
  mounted.push(r);
  await act(async () => {
    await new Promise((res) => setTimeout(res, 0));
  });
  return seen;
}

const attr = () => document.documentElement.hasAttribute("data-rail-attach");

test("not answered at first (off); on once the read says so, mirrored on <html>", async () => {
  answer = async () => ({ rail_attach: { enabled: true } });
  const seen = await probe();
  expect(seen[0]).toEqual({ known: null, on: false });
  expect(seen[seen.length - 1]).toEqual({ known: true, on: true });
  expect(railAttachNow()).toBe(true);
  expect(attr()).toBe(true);
});

test("an absent field (an older server) is a known off, no attribute", async () => {
  answer = async () => ({});
  const seen = await probe();
  expect(seen[seen.length - 1]).toEqual({ known: false, on: false });
  expect(attr()).toBe(false);
});

test("a publish beats a slower in-flight read and flips the attribute", async () => {
  let release!: (v: unknown) => void;
  answer = () => new Promise((res) => (release = res));
  const seen = await probe();
  await act(async () => {
    publishRailAttach({ enabled: true });
  });
  expect(seen[seen.length - 1]).toEqual({ known: true, on: true });
  expect(attr()).toBe(true);
  await act(async () => {
    release({ rail_attach: { enabled: false } });
    await new Promise((res) => setTimeout(res, 0));
  });
  expect(seen[seen.length - 1]).toEqual({ known: true, on: true });
  await act(async () => {
    publishRailAttach({ enabled: false });
  });
  expect(attr()).toBe(false);
});
