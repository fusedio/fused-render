// A task notification follows T3: a subagent's is a link row to its peek, other
// kinds a one-line per-kind icon row. No mail (Inbox) glyph anywhere.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterEach, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { act, create, type ReactTestInstance } from "react-test-renderer";

import type { NoticeSegment, TaskRecord } from "../protocol/types";
import { NoticeView } from "./NoticeView";
import { SegmentView } from "./SegmentView";
import { planExchanges } from "../protocol/exchanges";
import type { Turn } from "../protocol/controller-api";
import { AgentPeekContext, TasksContext } from "./tasksContext";

const mounted: Array<ReturnType<typeof create>> = [];
afterEach(() => {
  for (const r of mounted.splice(0)) act(() => r.unmount());
});

const rec = (over: Partial<TaskRecord>): TaskRecord =>
  ({
    id: "a1", description: "Audit the cache", kind: "agent", type: "local_agent", subagent_type: "Explore",
    isolation: "", tool_use_id: "toolu_1", status: "completed", started_at: 1, ended_at: 2,
    backgrounded: true, usage: null, error: "", summary: "", events: 0, ...over,
  }) as TaskRecord;

const seg = (over: Partial<NoticeSegment>): NoticeSegment =>
  ({ kind: "notice", text: "Agent done", status: "completed", source: "task", ...over }) as NoticeSegment;

function mount(s: NoticeSegment, tasks: TaskRecord[], peek: ((t: TaskRecord) => void) | null) {
  const index = new Map(tasks.map((t) => [t.id, t]));
  let r!: ReturnType<typeof create>;
  act(() => {
    r = create(
      <TasksContext.Provider value={index}>
        <AgentPeekContext.Provider value={peek}>
          <NoticeView seg={s} />
        </AgentPeekContext.Provider>
      </TasksContext.Provider>,
    );
  });
  mounted.push(r);
  return r;
}
const svgClass = (r: ReturnType<typeof create>) =>
  r.root.findAll((n: ReactTestInstance) => typeof n.type === "string" && n.type === "svg").map((n) => String(n.props.className));
const text = (r: ReturnType<typeof create>) => JSON.stringify(r.toJSON());

test("an agent notification is a Bot link row that opens the peek", () => {
  const peek = mock((_t: TaskRecord) => {});
  const r = mount(seg({ task_id: "a1" }), [rec({})], peek);
  expect(text(r)).toContain("Audit the cache");
  expect(text(r)).toContain("Finished");
  expect(text(r)).toContain("agent-card-avatar");
  expect(text(r)).toContain("agent-card-dot is-done");
  act(() => r.root.findByType("button").props.onClick());
  expect(peek).toHaveBeenCalledTimes(1);
});

test("an agent notification matches by tool_use_id and is inert without a peek", () => {
  const r = mount(seg({ tool_use_id: "toolu_1" }), [rec({ status: "failed" })], null);
  expect(text(r)).toContain("Failed");
  expect(r.root.findAllByType("button").length).toBe(0);
});

test("a shell notification is a terminal-icon row, never an Inbox", () => {
  const r = mount(seg({ task_id: "b1", text: "Background command finished" }), [rec({ id: "b1", kind: "shell", tool_use_id: "" })], null);
  expect(text(r)).toContain("Background command finished");
  expect(svgClass(r).join(" ")).toContain("lucide-square-terminal");
  expect(svgClass(r).join(" ")).not.toContain("inbox");
});

test("a compact notice gets the shrink icon", () => {
  const r = mount(seg({ source: "compact", status: "", text: "Context compacted" }), [], null);
  expect(svgClass(r).join(" ")).toContain("lucide-shrink");
});

test("an old notice with no ids still renders, failed in the error tone", () => {
  const r = mount(seg({ status: "failed", text: "Background command failed" }), [], null);
  expect(text(r)).toContain("Background command failed");
  expect(svgClass(r).join(" ")).toContain("lucide-circle-x");
});

test("NoticeView does not import Inbox", () => {
  expect(readFileSync(new URL("./NoticeView.tsx", import.meta.url), "utf8")).not.toContain("Inbox");
});

test("a hand-back notice is not drawn under its agent's card in the same exchange, but is for an earlier exchange's card", () => {
  const card = { kind: "tool", id: "toolu_1", name: "Agent", input: { description: "Audit the cache" }, status: "ok", output: "done", images: [] };
  const note = { kind: "notice", text: "Agent done", status: "completed", tool_use_id: "toolu_1" };
  const turns = [
    { role: "user", key: "u1", text: "q" },
    { role: "assistant", key: "a1", text: "", segments: [card] },
    { role: "assistant", key: "a2", text: "", segments: [note] },
    { role: "user", key: "u2", text: "q2" },
    { role: "assistant", key: "a3", text: "", segments: [note, { kind: "text", text: "ok" }] },
  ] as unknown as Turn[];
  // open: the fold would otherwise hide a lone notice and prove nothing.
  const plans = planExchanges(turns, { open: new Set(["a1", "a3"]), running: false, worked: new Map() });
  const draw = (key: string, segments: unknown[]) => {
    let r!: ReturnType<typeof create>;
    act(() => {
      r = create(
        <TasksContext.Provider value={new Map()}>
          <SegmentView segments={segments as never} plan={plans.get(key)!} />
        </TasksContext.Provider>,
      );
    });
    mounted.push(r);
    return text(r);
  };
  expect(draw("a2", [note])).not.toContain("seg-notice");
  expect(draw("a3", [note, { kind: "text", text: "ok" }])).toContain("seg-notice");
});
