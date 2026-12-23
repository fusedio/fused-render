// A tool auto mode's classifier refused: the chip says why and offers the one
// button that lets that call run. react-test-renderer, the chip-copy pattern.
import { afterEach, expect, test } from "bun:test";
import { act, create, type ReactTestRendererJSON } from "react-test-renderer";

import { PERMISSION_HINTS } from "@platform/lib/permission-modes";

import {
  AllowDeniedContext,
  ChatBusyContext,
  DeniedRiskContext,
  type AllowDenied,
  type DeniedRisk,
} from "./allowDeniedContext";
import { AutoApprovedContext } from "./autoApprovedContext";
import { createCardPolicy, CardPolicyProvider } from "./cardPolicy";
import { DeniedLine } from "./DeniedLine";
import { ToolChip } from "./ToolChip";
import type { ToolSegment } from "../protocol/types";

type Json = ReactTestRendererJSON;

const mounted: Array<ReturnType<typeof create>> = [];
afterEach(() => {
  for (const r of mounted.splice(0)) act(() => r.unmount());
});

function mount(seg: Partial<ToolSegment>, allow: AllowDenied | null, risk: DeniedRisk | null = null, busy = false) {
  let r!: ReturnType<typeof create>;
  act(() => {
    r = create(
      <CardPolicyProvider value={createCardPolicy()}>
        <AllowDeniedContext.Provider value={allow}>
          <DeniedRiskContext.Provider value={risk}>
          <ChatBusyContext.Provider value={busy}>
          <ToolChip
            seg={
              {
                kind: "tool",
                id: "t1",
                name: "Bash",
                status: "error",
                input: { command: "git push --force" },
                output: "refused",
                images: [],
                denied: { reason: "Git Destructive" },
                ...seg,
              } as ToolSegment
            }
            cardKey="k"
          />
          </ChatBusyContext.Provider>
          </DeniedRiskContext.Provider>
        </AllowDeniedContext.Provider>
      </CardPolicyProvider>,
    );
  });
  mounted.push(r);
  return r;
}

function find(node: Json | Json[] | null, pred: (n: Json) => boolean): Json[] {
  const out: Json[] = [];
  const walk = (n: Json | string | null) => {
    if (!n || typeof n === "string") return;
    if (pred(n)) out.push(n);
    for (const k of n.children ?? []) walk(k as Json | string);
  };
  for (const n of Array.isArray(node) ? node : [node]) walk(n);
  return out;
}
const cls = (c: string) => (n: Json) => (n.props as { className?: string }).className === c;
const text = (n: Json | Json[] | null): string =>
  (Array.isArray(n) ? n : [n]).map((x) => flat(x)).join("");
function flat(n: Json | string | null): string {
  if (!n) return "";
  if (typeof n === "string") return n;
  return (n.children ?? []).map((k) => flat(k as Json | string)).join("");
}
const button = (r: ReturnType<typeof create>) => find(r.toJSON(), cls("chip-denied-btn"))[0];

test("a denied chip says why and offers Allow", () => {
  const r = mount({}, async () => {});
  expect(text(find(r.toJSON(), cls("chip-denied-why")))).toBe("Blocked by auto mode · Git Destructive");
  const b = button(r)!;
  expect(text(b)).toBe("Allow");
  expect((b.props as { disabled?: boolean }).disabled).toBe(false);
});

test("a refusal that gave no reason still reads as one", () => {
  const r = mount({ denied: { reason: "" } }, null);
  expect(text(find(r.toJSON(), cls("chip-denied-why")))).toBe("Blocked by auto mode");
});

test("no button where nothing can be sent (history only, another agent)", () => {
  const r = mount({}, null);
  expect(find(r.toJSON(), cls("chip-denied-why"))).toHaveLength(1);
  expect(button(r)).toBeUndefined();
});

test("a chip that was not refused has no denied line", () => {
  const r = mount({ denied: undefined }, async () => {});
  expect(find(r.toJSON(), cls("chip-denied"))).toHaveLength(0);
});

test("clicking Allow asks for THIS call by its tool_use id", async () => {
  const calls: string[] = [];
  const r = mount({}, async (id) => {
    calls.push(id);
  });
  await act(async () => {
    (button(r)!.props as { onClick: () => void }).onClick();
  });
  expect(calls).toEqual(["t1"]);
});

test("an approved call reads Allowed and cannot be clicked again", () => {
  const r = mount({ denied: { reason: "Git Destructive", allowed: true } }, async () => {});
  const b = button(r)!;
  expect(text(b)).toBe("Allowed");
  expect((b.props as { disabled?: boolean }).disabled).toBe(true);
});

test("an approved call reads Allowed even where nothing can be sent", () => {
  const r = mount({ denied: { reason: "X", allowed: true } }, null);
  expect(text(button(r)!)).toBe("Allowed");
  expect((button(r)!.props as { disabled?: boolean }).disabled).toBe(true);
});

test("a failed allow says so and keeps the button", async () => {
  const r = mount({}, async () => {
    throw new Error("no live session");
  });
  await act(async () => {
    (button(r)!.props as { onClick: () => void }).onClick();
  });
  expect(text(find(r.toJSON(), cls("chip-denied-err")))).toBe("no live session");
  expect(text(button(r)!)).toBe("Allow");
});

test("the Auto hint says risky actions are refused and can be allowed from the chat", () => {
  expect(PERMISSION_HINTS.auto).toContain("refuses risky ones");
  expect(PERMISSION_HINTS.auto).toContain("allow a refused action from the chat");
  expect(PERMISSION_HINTS.auto).not.toContain("holds the rest");
});

test("a chip whose call Ask when risky ran without a card carries the note", () => {
  let r!: ReturnType<typeof create>;
  act(() => {
    r = create(
      <CardPolicyProvider value={createCardPolicy()}>
        <AutoApprovedContext.Provider value={{ t1: "Auto-approved · low risk" }}>
          <ToolChip
            seg={
              { kind: "tool", id: "t1", name: "Bash", status: "ok", input: { command: "ls" }, output: "a", images: [] } as ToolSegment
            }
            cardKey="k"
          />
        </AutoApprovedContext.Provider>
      </CardPolicyProvider>,
    );
  });
  mounted.push(r);
  const note = find(r.toJSON() as Json, cls("chip-auto"));
  expect(note.length).toBe(1);
  expect(JSON.stringify(note[0].children)).toContain("Auto-approved · low risk");
});

test("the line carries the card's risk read: severity first, then the summary", () => {
  let push!: (r: { severity: string; summary: string }) => void;
  const watched: string[] = [];
  const risk: DeniedRisk = (id, onRead) => {
    watched.push(id);
    push = onRead;
    return () => {};
  };
  const r = mount({}, async () => {}, risk);
  expect(watched).toEqual(["t1"]);
  expect(find(r.toJSON(), cls("chip-denied-risk"))).toHaveLength(0);
  act(() => push({ severity: "high", summary: "" }));
  const pill = find(r.toJSON(), (n) => (n.props as { className?: string }).className === "gate-pill high");
  expect(text(pill)).toBe("High risk");
  expect(find(r.toJSON(), cls("gate-sum"))).toHaveLength(0);
  act(() => push({ severity: "high", summary: "Force-pushes over the remote branch." }));
  expect(text(find(r.toJSON(), cls("gate-sum")))).toBe("Force-pushes over the remote branch.");
});

test("no risk read where none can be fetched, and a failed read draws nothing", () => {
  const r = mount({}, async () => {}, null);
  expect(find(r.toJSON(), cls("chip-denied-risk"))).toHaveLength(0);
  let push!: (r: { severity: string; summary: string; failed?: boolean }) => void;
  const r2 = mount({}, async () => {}, (_id, on) => {
    push = on;
    return () => {};
  });
  act(() => push({ severity: "", summary: "", failed: true }));
  expect(find(r2.toJSON(), cls("chip-denied-risk"))).toHaveLength(0);
});

test("an approved call reads Allowed · retrying while its turn runs", () => {
  const r = mount({ denied: { reason: "X", allowed: true } }, async () => {}, null, true);
  expect(text(button(r)!)).toBe("Allowed · retrying");
  const idle = mount({ denied: { reason: "X", allowed: true } }, async () => {}, null, false);
  expect(text(button(idle)!)).toBe("Allowed");
});

test("a line reused for another tool call drops the previous call's risk read", () => {
  const pushes: Record<string, (r: { severity: string; summary: string }) => void> = {};
  const risk: DeniedRisk = (id, onRead) => {
    pushes[id] = onRead;
    return () => {};
  };
  const render = (id: string) => (
    <CardPolicyProvider value={createCardPolicy()}>
      <AllowDeniedContext.Provider value={async () => {}}>
        <DeniedRiskContext.Provider value={risk}>
          <DeniedLine seg={{ kind: "tool", id, name: "Bash", denied: { reason: "X" } } as unknown as ToolSegment} />
        </DeniedRiskContext.Provider>
      </AllowDeniedContext.Provider>
    </CardPolicyProvider>
  );
  let r!: ReturnType<typeof create>;
  act(() => {
    r = create(render("t1"));
  });
  mounted.push(r);
  act(() => pushes.t1!({ severity: "high", summary: "Force-pushes." }));
  expect(find(r.toJSON(), cls("gate-sum"))).toHaveLength(1);
  act(() => r.update(render("t2")));
  expect(find(r.toJSON(), cls("chip-denied-risk"))).toHaveLength(0);
});
