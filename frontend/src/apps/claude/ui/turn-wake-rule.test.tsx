// A later reply (after a wake): one chosen break draws the "New" line, the rest are invisible anchors.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";

const { Turn } = await import("./Turn");
const { SegmentView } = await import("./SegmentView");
const { planExchanges } = await import("../protocol/exchanges");
const { WakeNewContext } = await import("./WakeNewContext");

import type { Turn as TurnT } from "../protocol/controller-api";
import type { Segment } from "../protocol/types";

const seg = (o: Record<string, unknown>) => o as unknown as Segment;
const render = (asst: TurnT, running = false) => {
  const plans = planExchanges([{ role: "user", key: "u", text: "q" } as TurnT, asst], { open: new Set(), running, worked: new Map() });
  return renderToStaticMarkup(createElement(Turn, { turn: asst, plan: plans.get(asst.key)! }));
};
const ts = Date.now() / 1000;
const segs = [
  seg({ kind: "text", text: "first answer" }),
  seg({ kind: "notice", text: "done", wake: true, source: "task", ts }),
  seg({ kind: "text", text: "later reply" }),
];

const withNew = (id: string | null, el: React.ReactElement) => createElement(WakeNewContext.Provider, { value: id }, el);

describe("Turn wake rule", () => {
  test("a settled turn draws an invisible anchor, no text, by default", () => {
    const out = render({ role: "assistant", key: "a1", text: "", segments: segs } as TurnT);
    expect(out).toContain('class="chat-wakerule"');
    expect(out).toContain('aria-hidden="true"');
    expect(out).toContain('data-wake-key="a1:1"');
    expect(out).not.toContain("chat-newrule");
    expect(out).not.toContain("Background task finished");
    expect(out.indexOf("chat-wakerule")).toBeLessThan(out.indexOf("later reply"));
    expect(out.indexOf("first answer")).toBeLessThan(out.indexOf("chat-wakerule"));
  });
  test("a live turn keeps the anchor", () => {
    const out = render({ role: "assistant", key: "a1", text: "", segments: segs, streaming: true } as TurnT, true);
    expect(out).toContain('data-wake-key="a1:1"');
  });
  test("the chosen id renders one New rule", () => {
    const plan = { wakeBreaks: [{ id: "a1:1", at: 2, source: "task" }, { id: "a1:3", at: 2, source: "peer" }] };
    const out = renderToStaticMarkup(
      withNew("a1:3", createElement(SegmentView, { segments: segs, plan: plan as never } as never)),
    );
    expect(out.match(/chat-newrule/g)?.length).toBe(1);
    expect(out).toMatch(/class="chat-newrule chat-wakerule"[^>]*data-wake-key="a1:3"[^>]*>New</);
    expect(out).toMatch(/class="chat-wakerule" aria-hidden="true" data-wake-key="a1:1"/);
  });
  test("two breaks at one anchor still render two elements", () => {
    const plan = { wakeBreaks: [{ id: "a1:1", at: 2, source: "task" }, { id: "a1:3", at: 2, source: "peer" }] };
    const out = renderToStaticMarkup(
      createElement(SegmentView, { segments: segs, plan: plan as never } as never),
    );
    expect(out.match(/chat-wakerule/g)?.length).toBe(2);
    expect(out).toContain('data-wake-key="a1:1"');
    expect(out).toContain('data-wake-key="a1:3"');
  });
  test("a break that is the turn's first drawn thing carries data-wake-lead, one after content does not", () => {
    const lead = renderToStaticMarkup(
      createElement(SegmentView, { segments: segs.slice(2), plan: { wakeBreaks: [{ id: "a1:1", at: 0, source: "task" }] } as never } as never),
    );
    expect(lead).toContain('data-wake-lead="1"');
    const after = renderToStaticMarkup(
      createElement(SegmentView, { segments: segs, plan: { wakeBreaks: [{ id: "a1:1", at: 2, source: "task" }] } as never } as never),
    );
    expect(after).not.toContain("data-wake-lead");
    const chosen = renderToStaticMarkup(
      withNew("a1:1", createElement(SegmentView, { segments: segs.slice(2), plan: { wakeBreaks: [{ id: "a1:1", at: 0, source: "task" }] } as never } as never)),
    );
    expect(chosen).toMatch(/chat-newrule[^>]*data-wake-lead="1"/);
  });
  test("no wake, no rule", () => {
    const out = render({ role: "assistant", key: "a1", text: "", segments: [segs[0]!] } as TurnT);
    expect(out).not.toContain("chat-wakerule");
  });
});
