// A later reply (after a wake) starts with a rule, in a settled and a live turn.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";

const { Turn } = await import("./Turn");
const { SegmentView } = await import("./SegmentView");
const { planExchanges } = await import("../protocol/exchanges");
const { wakeLabel } = await import("../protocol/wake-label");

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

describe("Turn wake rule", () => {
  test("a settled turn draws the rule before the later reply", () => {
    const out = render({ role: "assistant", key: "a1", text: "", segments: segs } as TurnT);
    expect(out).toContain('class="chat-wakerule"');
    expect(out).toContain('data-wake-key="a1:1"');
    expect(out).toContain("Background task finished");
    expect(out.indexOf("chat-wakerule")).toBeLessThan(out.indexOf("later reply"));
    expect(out.indexOf("first answer")).toBeLessThan(out.indexOf("chat-wakerule"));
  });
  test("a live turn draws it before the notice", () => {
    const out = render({ role: "assistant", key: "a1", text: "", segments: segs, streaming: true } as TurnT, true);
    expect(out).toContain('data-wake-key="a1:1"');
  });
  test("two breaks at one anchor draw two rules", () => {
    const plan = { wakeBreaks: [{ id: "a1:1", at: 2, source: "task" }, { id: "a1:3", at: 2, source: "peer" }] };
    const out = renderToStaticMarkup(
      createElement(SegmentView, { segments: segs, plan: plan as never } as never),
    );
    expect(out.match(/chat-wakerule/g)?.length).toBe(2);
    expect(out).toContain('data-wake-key="a1:1"');
    expect(out).toContain('data-wake-key="a1:3"');
  });
  test("no wake, no rule", () => {
    const out = render({ role: "assistant", key: "a1", text: "", segments: [segs[0]!] } as TurnT);
    expect(out).not.toContain("chat-wakerule");
  });
});

describe("wakeLabel", () => {
  const now = new Date(2026, 11, 29, 15, 0);
  const at = (d: Date) => d.getTime() / 1000;
  test("today: clock and reason", () => {
    expect(wakeLabel({ source: "peer", ts: at(new Date(2026, 11, 29, 9, 5)) }, now)).toBe("9:05 am · Message from another agent");
  });
  test("another day: short date first", () => {
    expect(wakeLabel({ source: "wake", ts: at(new Date(2026, 11, 27, 21, 30)) }, now)).toBe("Dec 27, 9:30 pm · Scheduled wake-up");
  });
  test("no clock, unknown source", () => {
    expect(wakeLabel({ source: "task" }, now)).toBe("Background task finished");
    expect(wakeLabel({}, now)).toBe("Later reply");
  });
});
