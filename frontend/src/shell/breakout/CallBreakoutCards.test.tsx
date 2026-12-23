import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { useEffect } from "react";
import { act, create } from "react-test-renderer";

import { getCallBreakouts, openCallBreakout, resetCallBreakouts, type CallBreakoutWindow } from "@platform/lib/call-breakouts";
import { CallBreakoutCard, callBreakoutAddText } from "./CallBreakoutCards";

// FloatingCard reads the window's size; give it one, and restore after.
const saved: [string, unknown][] = [];
beforeAll(() => {
  for (const [k, v] of Object.entries({ innerWidth: 2000, innerHeight: 1500 })) {
    saved.push([k, (window as unknown as Record<string, unknown>)[k]]);
    (window as unknown as Record<string, unknown>)[k] = v;
  }
});
afterAll(() => {
  for (const [k, v] of saved) (window as unknown as Record<string, unknown>)[k] = v;
});
afterEach(() => resetCallBreakouts());

const turns = [
  { role: "user", text: "When does it ship?", key: "u" },
  { role: "assistant", text: "Tuesday, per plan.md.", key: "a" },
] as never;

test("the window resumes the existing breakout: its session, breakout posture, its folder", () => {
  let seen: Record<string, unknown> = {};
  const Spy = (props: Record<string, unknown>) => {
    seen = props;
    return null;
  };
  openCallBreakout({ items: [{ session: "brk-1", file: "/w/proj", question: "When?" }] });
  const win = getCallBreakouts()[0];
  let r!: ReturnType<typeof create>;
  act(() => {
    r = create(<CallBreakoutCard win={win} index={0} mount={Spy as never} />, { createNodeMock: () => ({ getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 500 }) }) });
  });
  expect(seen).toMatchObject({ breakout: true, breakoutSession: "brk-1", file: "/w/proj", chatOnly: true, paramsSource: "memory" });
  expect(seen.breakoutContext).toBeUndefined();
  // "Breakout · not in your chat"; no Add without a chat to add to.
  const text = JSON.stringify(r.toJSON());
  expect(text).toContain("Breakout");
  expect(text).toContain("· not in your chat");
  expect(r.root.findAll((n) => n.type === "button" && n.props.children === "Add to chat")).toHaveLength(0);
});

test("Add to chat hands ONE message from the window's transcript, tells the block, and closes", () => {
  const sent: string[] = [];
  const added: string[] = [];
  const Chat = ({ onBreakoutState }: { onBreakoutState: (s: { sessionId: string; turns: never }) => void }) => {
    useEffect(() => onBreakoutState({ sessionId: "brk-1", turns }), [onBreakoutState]);
    return null;
  };
  openCallBreakout({
    items: [{ session: "brk-1", file: "/w", question: "When does it ship?", who: "Sina", qid: "q1", source: "plan.md", conf: "solid" }],
    handoff: (t) => sent.push(t),
    onAdded: (i) => added.push(i.qid ?? ""),
  });
  const win: CallBreakoutWindow = getCallBreakouts()[0];
  let r!: ReturnType<typeof create>;
  act(() => {
    r = create(<CallBreakoutCard win={win} index={0} mount={Chat as never} />, { createNodeMock: () => ({ getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 500 }) }) });
  });
  const add = r.root.find((n) => n.type === "button" && n.props.children === "Add to chat");
  expect(add.props.disabled).toBe(false);
  act(() => add.props.onClick());
  expect(sent).toEqual(["From the call — Sina asked: “When does it ship?”\nAnswer: Tuesday, per plan.md.\nSource: plan.md · Solid"]);
  expect(added).toEqual(["q1"]);
  expect(getCallBreakouts()).toHaveLength(0);
});

test("from the call-end list (no question known): the transcript's first message is the question", () => {
  expect(callBreakoutAddText({ session: "s", file: "/w" }, turns)).toBe("From the call: “When does it ship?”\nAnswer: Tuesday, per plan.md.");
  expect(callBreakoutAddText({ session: "s", file: "/w", answer: "Block's answer" }, [] as never)).toBe(
    "From the call: “A question from the call”\nAnswer: Block's answer",
  );
});

test("several breakouts page ‹ n/m › in the head", () => {
  openCallBreakout({ items: [{ session: "a", file: "/w" }, { session: "b", file: "/w" }] });
  let seen: Record<string, unknown> = {};
  const Spy = (props: Record<string, unknown>) => {
    seen = props;
    return null;
  };
  const draw = () => {
    let r!: ReturnType<typeof create>;
    act(() => {
      r = create(<CallBreakoutCard win={getCallBreakouts()[0]} index={0} mount={Spy as never} />, { createNodeMock: () => ({ getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 500 }) }) });
    });
    return r;
  };
  let r = draw();
  expect(seen.breakoutSession).toBe("a");
  expect(JSON.stringify(r.toJSON())).toContain('"1","/","2"');
  act(() => r.root.findByProps({ "aria-label": "Next breakout" }).props.onClick());
  r = draw();
  expect(seen.breakoutSession).toBe("b");
});
