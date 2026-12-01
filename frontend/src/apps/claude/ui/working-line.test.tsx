// The working line, its hide rule, and the background control (Ctrl+B hook and the running row's button). Props only
// (no mock.module); react-test-renderer has no DOM, so the document keydown
// listener is driven through a real event bus swapped onto `document`.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import type { TaskRecord } from "../protocol/types";
import type { Working } from "../protocol/controller-api";

const { WorkingLine, backgroundable, workingLineHidden } = await import("./WorkingLine");
const { useBackgroundShortcut, __resetBackgroundKeyState } = await import("./background-shortcut");
const { LiveTail } = await import("./LiveTail");
const { RunControlsContext } = await import("./run-controls");
const React = await import("react");
const { AgentProvider, useAgent } = await import("./agent-context");

const doc = globalThis.document as unknown as Record<string, unknown>;
const saved = { add: doc.addEventListener, remove: doc.removeEventListener };
const bus = new EventTarget();
beforeAll(() => {
  doc.addEventListener = bus.addEventListener.bind(bus);
  doc.removeEventListener = bus.removeEventListener.bind(bus);
});
afterAll(() => {
  doc.addEventListener = saved.add;
  doc.removeEventListener = saved.remove;
});

function working(over: Partial<Working> = {}, toolOver: Record<string, unknown> = {}): Working {
  return {
    startedAt: Date.now(),
    tokens: 0,
    phase: "tooling",
    retry: null,
    external: false,
    activity: { tool: { id: "toolu_1", name: "Bash", detail: "sleep 60", ...toolOver } },
    ...over,
  } as unknown as Working;
}

function task(over: Record<string, unknown> = {}) {
  return {
    id: "b1",
    description: "",
    kind: "shell",
    type: "local_bash",
    subagent_type: "",
    isolation: "",
    tool_use_id: "toolu_1",
    status: "running",
    started_at: 0,
    ended_at: null,
    backgrounded: false,
    usage: null,
    error: "",
    summary: "",
    events: 0,
    ...over,
  } as unknown as TaskRecord;
}
const T = [task()];

const mounted: ReactTestRenderer[] = [];
// The renderer has no DOM, so the line's ref is a stub whose `closest` names
// the chat-root it sits in (a fresh one per mount unless given).
function mount(el: React.ReactElement, chatRoot: object = { contains: () => true, isConnected: true }): ReactTestRenderer {
  let r!: ReactTestRenderer;
  act(() => {
    r = create(el, { createNodeMock: () => ({ closest: () => chatRoot }) });
  });
  mounted.push(r);
  return r;
}
afterEach(() => {
  __resetBackgroundKeyState();
  while (mounted.length) {
    const r = mounted.pop()!;
    act(() => r.unmount());
  }
});

function press(type: string, target: unknown) {
  const ev = new Event(type);
  Object.defineProperty(ev, "target", { value: { closest: () => target } });
  act(() => void bus.dispatchEvent(ev));
}

function key(init: Record<string, unknown>) {
  let prevented = false;
  const props = {
    key: "b",
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    target: null,
    ...init,
  };
  const ev = new Event("keydown");
  for (const [k, v] of Object.entries(props)) Object.defineProperty(ev, k, { value: v });
  Object.defineProperty(ev, "defaultPrevented", { get: () => prevented });
  Object.defineProperty(ev, "preventDefault", { value: () => (prevented = true) });
  act(() => void bus.dispatchEvent(ev));
  return () => prevented;
}

const hostParent = (n: { parent: unknown }): string => {
  let p = n.parent as { type: unknown; props: { className?: string }; parent: unknown } | null;
  while (p && typeof p.type !== "string") p = p.parent as typeof p;
  return String(p?.props.className ?? "");
};
const buttons = (r: ReactTestRenderer) => r.root.findAllByType("button");

describe("backgroundable", () => {
  test("truth table", () => {
    expect(backgroundable(working(), "running", T)).toBe(true);
    expect(backgroundable(working({}, { name: "Read" }), "running", T)).toBe(false);
    expect(backgroundable(working({ phase: "composing" }), "running", T)).toBe(false);
    expect(backgroundable(working({ external: true }), "running", T)).toBe(false);
    expect(backgroundable(working(), "stopping", T)).toBe(false);
    expect(backgroundable(working({}, { id: "" }), "running", T)).toBe(false);
  });

  test("needs a matching running, not-yet-backgrounded task", () => {
    expect(backgroundable(working(), "running")).toBe(false);
    expect(backgroundable(working(), "running", [])).toBe(false);
    expect(backgroundable(working(), "running", [task({ tool_use_id: "toolu_other" })])).toBe(false);
    expect(backgroundable(working(), "running", [task({ backgrounded: true })])).toBe(false);
    expect(backgroundable(working(), "running", [task({ status: "completed" })])).toBe(false);
  });

  test("a foreground subagent (Agent, or its older name Task) with a matching running task", () => {
    const sub = task({ id: "a1", kind: "agent", type: "local_agent", subagent_type: "general-purpose" });
    for (const name of ["Agent", "Task"]) {
      expect(backgroundable(working({}, { name }), "running", [sub])).toBe(true);
      expect(backgroundable(working({}, { name }), "running")).toBe(false);
      expect(backgroundable(working({}, { name }), "running", [])).toBe(false);
      expect(backgroundable(working({}, { name }), "running", [task({ ...sub, tool_use_id: "toolu_other" })])).toBe(false);
      expect(backgroundable(working({}, { name }), "running", [task({ ...sub, backgrounded: true })])).toBe(false);
      expect(backgroundable(working({}, { name }), "running", [task({ ...sub, status: "completed" })])).toBe(false);
      expect(backgroundable(working({ external: true }, { name }), "running", [sub])).toBe(false);
    }
  });
});


// The chat's side of Ctrl+B: Transcript claims the key with this hook whether or
// not a working line is drawn. `closest` on the node mock names the chat-root.
function Chat({ working: w, status, tasks, onBackground }: { working: Working; status: "running" | "stopping"; tasks?: TaskRecord[]; onBackground?: () => void }) {
  const ref = React.useRef<Element | null>(null);
  const agent = (React as any).useContext ? undefined : undefined;
  void agent;
  const claude = useAgent().backend === "claude"; // the gate Transcript applies
  useBackgroundShortcut(ref, claude && !!onBackground && backgroundable(w, status, tasks), onBackground);
  return <div ref={ref as React.RefObject<HTMLDivElement>} />;
}

describe("workingLineHidden", () => {
  const w = (o: Partial<Working> = {}, t: Record<string, unknown> = {}) => working(o, t);
  test("hidden for a running tool as the last live row", () => {
    expect(workingLineHidden(w(), "running", true)).toBe(true);
  });
  test("shown for every other state", () => {
    expect(workingLineHidden(w(), "running", false)).toBe(false);
    for (const phase of ["thinking", "composing", "requesting", "awaiting", "compacting"]) {
      expect(workingLineHidden(w({ phase } as Partial<Working>), "running", true)).toBe(false);
    }
    expect(workingLineHidden(w(), "stopping", true)).toBe(false);
    expect(workingLineHidden(w({ retry: { attempt: 1, status: 529 } } as Partial<Working>), "running", true)).toBe(false);
    expect(workingLineHidden(w({ external: true }), "running", true)).toBe(false);
    expect(workingLineHidden(w({ activity: {} } as Partial<Working>), "running", true)).toBe(false);
    expect(
      workingLineHidden(w({ activity: { hook: "SessionStart:startup", tool: { id: "t", name: "Bash" } } } as Partial<Working>), "running", true),
    ).toBe(false);
  });
});

describe("working line reads as a timeline row", () => {
  test("icon cell, label verb, right stamp; no brackets or detail", () => {
    const r = mount(<WorkingLine working={working()} status="running" label="Working" />);
    const cls = (c: string) => r.root.findAll((n) => typeof n.type === "string" && String(n.props.className ?? "").split(" ").includes(c));
    expect(cls("row-ico")).toHaveLength(1);
    expect(cls("row-label")).toHaveLength(1);
    const stamp = cls("row-stamp")[0]!;
    expect(stamp.children.join("")).toMatch(/^\d+s$/);
    expect(JSON.stringify(r.toJSON())).not.toContain("sleep 60");
  });
});

describe("working line has no stop or background button", () => {
  test("none by default; stop only with showStop; never when readOnly", () => {
    const base = { working: working(), status: "running" as const };
    expect(buttons(mount(<WorkingLine {...base} onStop={() => {}} />))).toHaveLength(0);
    const withStop = buttons(mount(<WorkingLine {...base} onStop={() => {}} showStop />));
    expect(withStop).toHaveLength(1);
    expect(withStop[0].props.className).toBe("stop");
    expect(buttons(mount(<WorkingLine {...base} showStop readOnly />))).toHaveLength(0);
  });
});

describe("running row background button", () => {
  const seg = (o: Record<string, unknown> = {}) => ({ kind: "tool", id: "toolu_1", name: "Bash", input: { command: "sleep 60" }, status: "running", output: null, images: [], ...o });
  const row = (segs: unknown[], ctl: unknown) =>
    mount(
      <RunControlsContext.Provider value={ctl as never}>
        <LiveTail segs={segs as never} start={0} seq={1} />
      </RunControlsContext.Provider>,
    );
  const bgBtns = (r: ReactTestRenderer) => buttons(r).filter((b) => String(b.props.className).includes("bg-hint"));

  test("shown on the running call's row, calls onBackground, carries the title", () => {
    let n = 0;
    const r = row([seg()], { toolUseId: "toolu_1", title: "Send this command to the background (Ctrl+B)", onBackground: () => n++ });
    const bg = bgBtns(r);
    expect(bg).toHaveLength(1);
    expect(bg[0].props.className).toContain("bg-hint live-tail-bg");
    expect(JSON.stringify(r.toJSON())).toMatch(/bg-hint-key[\s\S]*(\u2303B|Ctrl\+B)[\s\S]*background/);
    expect(bg[0].props.title).toBe("Send this command to the background (Ctrl+B)");
    act(() => bg[0].props.onClick());
    expect(n).toBe(1);
  });
  test("absent without controls, for a finished row, or a different tool", () => {
    expect(bgBtns(row([seg()], null))).toHaveLength(0);
    expect(bgBtns(row([seg({ status: "ok", output: "x" })], { toolUseId: "toolu_1", title: "", onBackground: () => {} }))).toHaveLength(0);
    expect(bgBtns(row([seg()], { toolUseId: "toolu_other", title: "", onBackground: () => {} }))).toHaveLength(0);
  });
});

describe("the background hint is always visible", () => {
  const css = readFileSync(join(import.meta.dir, "../styles/transcript.css"), "utf8");
  const ruleOf = (sel: string) => {
    const i = css.indexOf(sel + " {");
    return i < 0 ? "" : css.slice(css.indexOf("{", i) + 1, css.indexOf("}", i));
  };
  test("no rule hides it at rest (no opacity 0, visibility, display none); hover only restyles", () => {
    for (const sel of [".chat-root .bg-hint", ".chat-root .live-tail > .live-tail-bg"]) {
      const rule = ruleOf(sel);
      expect(rule).not.toBe("");
      expect(rule).not.toMatch(/opacity:\s*0\s*;|visibility:\s*hidden|display:\s*none/);
    }
    expect(css).not.toMatch(/\.live-tail:hover\s*>\s*\.live-tail-bg/);
    expect(ruleOf(".chat-root .bg-hint")).toContain("var(--c-faint)");
    expect(css).not.toMatch(/bg-pill|agent-card-bg/);
    expect(ruleOf(".chat-root .bg-hint")).toMatch(/border:\s*0/);
  });
  test("a running subagent card with the matching id draws the hint inside its top-line meta; a finished or other one does not", () => {
    const { AgentCard } = require("./AgentCard");
    const seg = (o: Record<string, unknown> = {}) => ({ kind: "tool", id: "toolu_a", name: "Agent", input: { description: "dig" }, status: "running", output: null, images: [], ...o });
    const card = (sg: unknown, ctl: unknown) =>
      mount(
        <RunControlsContext.Provider value={ctl as never}>
          <AgentCard seg={sg as never} cardKey="k" body={null} />
        </RunControlsContext.Provider>,
      );
    const hints = (r: ReactTestRenderer) => r.root.findAll((x) => typeof x.type === "string" && String(x.props.className ?? "").split(" ").includes("bg-hint"));
    let n = 0;
    const ctl = { toolUseId: "toolu_a", title: "t", onBackground: () => n++ };
    const r = card(seg(), ctl);
    expect(hints(r)).toHaveLength(1);
    // inside the card's right-hand meta, not a separate line under the card
    expect(hostParent(hints(r)[0])).toBe("agent-card-side");
    act(() => hints(r)[0].props.onClick({ stopPropagation() {}, preventDefault() {} }));
    expect(n).toBe(1);
    expect(hints(card(seg({ status: "ok", output: "x" }), ctl))).toHaveLength(0);
    expect(hints(card(seg(), { ...ctl, toolUseId: "other" }))).toHaveLength(0);
  });
  test("a row that draws the hint claims it, and releases on unmount", () => {
    let claims = 0;
    const ctl = { toolUseId: "toolu_1", title: "t", onBackground: () => {}, claim: () => (claims++, () => void claims--) };
    const r = mount(
      <RunControlsContext.Provider value={ctl as never}>
        <LiveTail segs={[{ kind: "tool", id: "toolu_1", name: "Bash", input: { command: "x" }, status: "running", output: null, images: [] }] as never} start={0} seq={1} />
      </RunControlsContext.Provider>,
    );
    expect(claims).toBe(1);
    act(() => r.unmount());
    expect(claims).toBe(0);
  });
});

describe("fallback hint on the working line", () => {
  const ctl = { toolUseId: "t1", title: "Send this command to the background (Ctrl+B)", onBackground: () => {} };
  const w = (detail: string) => working({}, { id: "t1", detail });
  const hintsIn = (r: ReactTestRenderer) => buttons(r).filter((b) => String(b.props.className).includes("bg-hint"));
  test("one hint inside the .turn.working line, keycap + background, no separate line", () => {
    const r = mount(<WorkingLine working={w("sleep 60")} status="running" tasks={T} bg={ctl as never} />);
    const h = hintsIn(r);
    expect(h).toHaveLength(1);
    expect(JSON.stringify(r.toJSON())).toMatch(/bg-hint-key[\s\S]*(\u2303B|Ctrl\+B)[\s\S]*background/);
    expect(hostParent(h[0])).toBe("turn working");
    expect(JSON.stringify(r.toJSON())).not.toContain("bg-pill-line");
  });
  test("the verb names the command detail, single line; absent without bg", () => {
    const withBg = JSON.stringify(mount(<WorkingLine working={w("sleep 60\n && echo hi")} status="running" tasks={T} bg={ctl as never} />).toJSON());
    expect(withBg).toContain("Running sleep 60 && echo hi");
    const without = JSON.stringify(mount(<WorkingLine working={w("sleep 60")} status="running" tasks={T} />).toJSON());
    expect(without).not.toContain("Running sleep 60");
    expect(hintsIn(mount(<WorkingLine working={w("sleep 60")} status="running" tasks={T} />))).toHaveLength(0);
  });
});

describe("Ctrl+B", () => {
  test("calls onBackground on document.body", () => {
    let n = 0;
    mount(<Chat working={working()} status="running" tasks={T} onBackground={() => n++} />);
    const prevented = key({ ctrlKey: true });
    expect(n).toBe(1);
    expect(prevented()).toBe(true);
  });

  test("Cmd+B and Ctrl+Shift+B do nothing", () => {
    let n = 0;
    mount(<Chat working={working()} status="running" tasks={T} onBackground={() => n++} />);
    key({ metaKey: true });
    key({ ctrlKey: true, shiftKey: true });
    expect(n).toBe(0);
  });

  test("tool open but no task yet: Ctrl+B not claimed", () => {
    let n = 0;
    mount(<Chat working={working()} status="running" onBackground={() => n++} />);
    const prevented = key({ ctrlKey: true });
    expect(n).toBe(0);
    expect(prevented()).toBe(false);
  });

  test("not backgroundable: ignored and not prevented", () => {
    let n = 0;
    mount(
      <Chat working={working({ phase: "composing" })} status="running" tasks={T} onBackground={() => n++} />,
    );
    const prevented = key({ ctrlKey: true });
    expect(n).toBe(0);
    expect(prevented()).toBe(false);
  });
});

describe("backend and multi-chat", () => {
  test("a non-Claude backend gets no button and Ctrl+B is left alone", () => {
    let n = 0;
    mount(
      <AgentProvider backend="codex">
        <Chat working={working()} status="running" tasks={T} onBackground={() => n++} />
      </AgentProvider>,
    );
    const prevented = key({ ctrlKey: true });
    expect(n).toBe(0);
    expect(prevented()).toBe(false);
  });

  const two = () => {
    const calls: string[] = [];
    const rootA = { contains: () => true, isConnected: true };
    const rootB = { contains: () => true, isConnected: true };
    mount(<Chat working={working()} status="running" tasks={T} onBackground={() => calls.push("a")} />, rootA);
    mount(<Chat working={working()} status="running" tasks={T} onBackground={() => calls.push("b")} />, rootB);
    return { calls, rootA, rootB };
  };

  test("a loose Ctrl+B goes to the chat last clicked", () => {
    const { calls, rootB } = two();
    press("pointerdown", rootB);
    const prevented = key({ ctrlKey: true });
    expect(calls).toEqual(["b"]);
    expect(prevented()).toBe(true);
  });

  test("two claimants and no recorded interaction: neither fires", () => {
    const { calls } = two();
    const prevented = key({ ctrlKey: true });
    expect(calls).toEqual([]);
    expect(prevented()).toBe(false);
  });
});
