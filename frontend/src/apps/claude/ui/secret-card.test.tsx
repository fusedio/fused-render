// The private secret card: what the row's verdict reads as, and what the card
// does with the value (one send, field cleared before the await, restored only
// on a failed save, never written anywhere).
import { afterEach, expect, test } from "bun:test";
import { act, create, type ReactTestRendererJSON } from "react-test-renderer";

import { CardStack } from "./CardStack";
import { SecretCard } from "./SecretCard";
import { CardPolicyProvider, createCardPolicy } from "./cardPolicy";
import { ToolChip } from "./ToolChip";
import { canSubmitSecret, mayTakeFocus, reasonParts, secretAsk, secretOutcome, secretOutcomeOfOutput, secretReceipt } from "./secret-card-state";
import type { PermissionRow, ToolSegment } from "../protocol/types";

const mounted: Array<ReturnType<typeof create>> = [];
afterEach(() => {
  for (const r of mounted.splice(0)) act(() => r.unmount());
});

type Json = ReactTestRendererJSON;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- host props are untyped by react-test-renderer.
type Props = Record<string, any>;

function find(r: ReturnType<typeof create>, pick: (n: Json) => boolean): Json[] {
  const out: Json[] = [];
  const walk = (n: Json | string | null) => {
    if (!n || typeof n === "string") return;
    if (pick(n)) out.push(n);
    for (const k of n.children ?? []) walk(k as Json);
  };
  walk(r.toJSON() as Json);
  return out;
}
const textOf = (n: Json | string | null): string =>
  !n ? "" : typeof n === "string" ? n : (n.children ?? []).map((k) => textOf(k as Json)).join("");

const row = (over: Partial<PermissionRow> = {}): PermissionRow =>
  ({
    id: "req-1",
    tool: "request_secret",
    input: { label: "sudo password", reason: "to install the package" },
    created_at: 0,
    decision: "",
    scope: "",
    mode: "",
    answers: {},
    ...over,
  }) as PermissionRow;

const inputNode = { focus() {}, setSelectionRange() {}, selectionStart: 0, selectionEnd: 0 };

function mount(el: React.ReactElement) {
  let r!: ReturnType<typeof create>;
  act(() => {
    r = create(el, { createNodeMock: () => ({ querySelector: () => inputNode }) });
  });
  mounted.push(r);
  return r;
}

test("the verdict reads as saved, declined, timed out or cancelled", () => {
  expect(secretOutcome({ decision: "", reason: "" })).toBe("open");
  expect(secretOutcome({ decision: "secret_save", reason: "" })).toBe("saved");
  expect(secretOutcome({ decision: "deny", reason: "" })).toBe("declined");
  expect(secretOutcome({ decision: "deny", reason: "timeout" })).toBe("timeout");
  expect(secretOutcome({ decision: "deny", reason: "cancelled" })).toBe("cancelled");
  expect(secretOutcome({ decision: "expired", reason: "" })).toBe("cancelled");
});

test("a transcript output reads declined only for the decline sentence", () => {
  expect(secretOutcomeOfOutput("Saved to /x/y. The file")).toBe("saved");
  expect(secretOutcomeOfOutput("No answer in time. Don't")).toBe("timeout");
  expect(secretOutcomeOfOutput("The user declined. Don't ask")).toBe("declined");
  expect(secretOutcomeOfOutput("The request was cancelled. Don't")).toBe("cancelled");
  expect(secretOutcomeOfOutput("request_secret needs a label", "error")).toBe("cancelled");
  expect(secretOutcomeOfOutput("The user declined. Don't ask", "error")).toBe("cancelled");
  expect(secretOutcomeOfOutput("[Request interrupted by user]")).toBe("cancelled");
  expect(secretOutcomeOfOutput("")).toBe("cancelled");
  expect(secretOutcomeOfOutput(null)).toBe("cancelled");
});

test("the receipt line names the label and what happened", () => {
  expect(secretReceipt("sudo password", "saved")).toBe("✓ sudo password · Saved privately");
  expect(secretReceipt("sudo password", "declined")).toBe("– sudo password · Declined");
  expect(secretReceipt("", "timeout")).toBe("– a secret · Timed out");
});

test("the ask is read as plain trimmed strings, whatever the input is", () => {
  expect(secretAsk({ label: " x ", reason: "y" })).toEqual({ label: "x", reason: "y" });
  expect(secretAsk(null)).toEqual({ label: "", reason: "" });
  expect(secretAsk({ label: 3 })).toEqual({ label: "", reason: "" });
});

test("an empty value or a send in flight cannot be submitted; spaces are kept", () => {
  expect(canSubmitSecret("", false)).toBe(false);
  expect(canSubmitSecret("a b", true)).toBe(false);
  expect(canSubmitSecret(" ", false)).toBe(true);
});

test("the open card is a masked field with the password-manager opt-outs", () => {
  const r = mount(<SecretCard row={row()} onAnswer={async () => true} />);
  const input = find(r, (n) => n.type === "input")[0]!;
  const p = input.props as Props;
  expect(p.type).toBe("password");
  expect(p.autoComplete).toBe("off");
  expect(p.spellCheck).toBe(false);
  expect(p["data-1p-ignore"]).toBe(true);
  expect(p["data-lpignore"]).toBe("true");
  expect(p["data-bwignore"]).toBe(true);
  const text = textOf(r.toJSON() as Json);
  expect(text).toContain("sudo password");
  expect(text).toContain("Private · deleted after use");
  expect(text).toContain("to install the package");
  expect(text).toContain("Save securely");
  expect(text).toContain("Decline");
});

test("the eye toggles the field between masked and shown", () => {
  const r = mount(<SecretCard row={row()} onAnswer={async () => true} />);
  const eye = () => find(r, (n) => n.type === "button" && (n.props as Props).className === "secret-eye")[0]!;
  act(() => (eye().props as Props).onClick());
  expect((find(r, (n) => n.type === "input")[0]!.props as Props).type).toBe("text");
  expect((eye().props as Props)["aria-label"]).toBe("Hide value");
});

test("Save sends the value once, clears the field first, and a second submit while it is out does nothing", async () => {
  const sent: Array<[string, string | null]> = [];
  let release!: (v: boolean) => void;
  const r = mount(
    <SecretCard
      row={row()}
      onAnswer={(id, v) => {
        sent.push([id, v]);
        return new Promise<boolean>((res) => (release = res));
      }}
    />,
  );
  const type = (v: string) => act(() => (find(r, (n) => n.type === "input")[0]!.props as Props).onChange({ currentTarget: { value: v }, target: { value: v }, nativeEvent: { defaultPrevented: false } }));
  const form = () => find(r, (n) => n.type === "form")[0]!.props as Props;
  type("hunter2");
  act(() => form().onSubmit({ preventDefault() {} }));
  act(() => form().onSubmit({ preventDefault() {} }));
  expect(sent).toEqual([["req-1", "hunter2"]]);
  // Cleared while the request is out.
  expect((find(r, (n) => n.type === "input")[0]!.props as Props).value).toBe("");
  await act(async () => release(true));
  expect((find(r, (n) => n.type === "input")[0]!.props as Props).value).toBe("");
});

test("a failed save gives the typed value back and says why", async () => {
  const r = mount(<SecretCard row={row({ sendError: "the reply has already ended." })} onAnswer={async () => false} />);
  const input = () => find(r, (n) => n.type === "input")[0]!.props as Props;
  act(() => input().onChange({ currentTarget: { value: "hunter2" }, target: { value: "hunter2" }, nativeEvent: { defaultPrevented: false } }));
  await act(async () => (find(r, (n) => n.type === "form")[0]!.props as Props).onSubmit({ preventDefault() {} }));
  expect(input().value).toBe("hunter2");
  const alert = find(r, (n) => (n.props as Props).role === "alert")[0]!;
  expect(textOf(alert)).toContain("the reply has already ended.");
});

test("Decline sends null, and an empty value is never sent as a save", async () => {
  const sent: Array<string | null> = [];
  const r = mount(<SecretCard row={row()} onAnswer={async (_id, v) => (sent.push(v), true)} />);
  await act(async () => (find(r, (n) => n.type === "form")[0]!.props as Props).onSubmit({ preventDefault() {} }));
  expect(sent).toEqual([]);
  const decline = find(r, (n) => n.type === "button" && textOf(n) === "Decline")[0]!;
  await act(async () => (decline.props as Props).onClick());
  expect(sent).toEqual([null]);
});

test("an answered card is one muted receipt line with no field", () => {
  const r = mount(<SecretCard row={row({ decision: "secret_save" })} onAnswer={async () => true} />);
  expect(find(r, (n) => n.type === "input")).toHaveLength(0);
  expect(textOf(r.toJSON() as Json)).toBe("✓ sudo password · Saved privately");
});

test("the value is never logged", async () => {
  const seen: unknown[][] = [];
  const orig = { log: console.log, error: console.error, warn: console.warn };
  console.log = console.error = console.warn = (...a: unknown[]) => void seen.push(a);
  try {
    const r = mount(<SecretCard row={row()} onAnswer={async () => true} />);
    act(() => (find(r, (n) => n.type === "input")[0]!.props as Props).onChange({ currentTarget: { value: "hunter2" }, target: { value: "hunter2" }, nativeEvent: { defaultPrevented: false } }));
    await act(async () => (find(r, (n) => n.type === "form")[0]!.props as Props).onSubmit({ preventDefault() {} }));
  } finally {
    Object.assign(console, orig);
  }
  expect(JSON.stringify(seen)).not.toContain("hunter2");
});

test("the card stack draws a request_secret row as the secret card", () => {
  const noop = async () => {};
  const r = mount(
    <CardStack
      rows={[row()]}
      placement="open"
      actions={{
        decidePermission: noop,
        answerQuestion: noop,
        answerSecret: async () => true,
        decidePlan: noop,
        dismissCard: () => {},
      }}
    />,
  );
  expect(find(r, (n) => n.type === "form" && (n.props as Props)["data-perm-id"] === "req-1")).toHaveLength(1);
  expect(find(r, (n) => (n.props as Props).type === "password")).toHaveLength(1);
});

test("a held or queued decline reads as answered, never as an open card", () => {
  expect(secretOutcome({ decision: "", reason: "", held: true })).toBe("declined");
  expect(secretOutcome({ decision: "deny", reason: "", queuedAhead: "" })).toBe("declined");
  expect(secretOutcome({ decision: "secret_save", reason: "", held: true })).toBe("saved");
  expect(secretOutcome({ decision: "", reason: "", held: false })).toBe("open");
});

test("backtick spans in the reason are code, everything else stays plain text", () => {
  expect(reasonParts("Needed to run `sudo -S -p '' true` here <b>x</b>")).toEqual([
    { code: false, text: "Needed to run " },
    { code: true, text: "sudo -S -p '' true" },
    { code: false, text: " here <b>x</b>" },
  ]);
  expect(reasonParts("no spans")).toEqual([{ code: false, text: "no spans" }]);
  expect(reasonParts("lone ` tick")).toEqual([{ code: false, text: "lone ` tick" }]);
  expect(reasonParts("")).toEqual([]);
});

test("the card takes focus only when nobody is typing elsewhere", () => {
  const body = { contains: () => false };
  const composer = {};
  const inCard = {};
  const stack = { contains: (n: unknown) => n === inCard };
  expect(mayTakeFocus(null, body, stack)).toBe(true);
  expect(mayTakeFocus(body, body, stack)).toBe(true);
  expect(mayTakeFocus(inCard, body, stack)).toBe(true);
  expect(mayTakeFocus(composer, body, stack)).toBe(false);
  expect(mayTakeFocus(composer, body, null)).toBe(false);
  // Typing in another card's field inside the same stack is typing elsewhere.
  expect(mayTakeFocus({ tagName: "INPUT" }, body, { contains: () => true })).toBe(false);
  expect(mayTakeFocus({ tagName: "TEXTAREA" }, body, { contains: () => true })).toBe(false);
  expect(mayTakeFocus({ tagName: "DIV", isContentEditable: true }, body, { contains: () => true })).toBe(false);
  expect(mayTakeFocus({ tagName: "BUTTON" }, body, { contains: () => true })).toBe(true);
});

test("the reason shows its backtick spans as code and the privacy note sits after Decline", () => {
  const r = mount(
    <SecretCard row={row({ input: { label: "sudo password", reason: "Run `sudo -n true` now" } })} onAnswer={async () => true} />,
  );
  const codes = find(r, (n) => n.type === "code");
  expect(codes.map((c) => textOf(c))).toEqual(["sudo -n true"]);
  const actions = find(r, (n) => (n.props as Props).className === "gate-actions")[0]!;
  const kids = (actions.children ?? []) as Json[];
  expect(textOf(kids[kids.length - 1] ?? null)).toBe("Private · deleted after use");
  const head = find(r, (n) => String((n.props as Props).className).includes("secret-head"))[0]!;
  expect(textOf(head)).not.toContain("Private");
});

test("a late answer that lands as another decision leaves no value behind in the field", async () => {
  const r = mount(<SecretCard row={row()} onAnswer={async () => true} />);
  const input = () => find(r, (n) => n.type === "input")[0]!.props as Props;
  act(() => input().onChange({ currentTarget: { value: "hunter2" }, target: { value: "hunter2" }, nativeEvent: { defaultPrevented: false } }));
  await act(async () => (find(r, (n) => n.type === "form")[0]!.props as Props).onSubmit({ preventDefault() {} }));
  expect(input().value).toBe("");
});

test("a secret ask's row is plain text: no trigger button and no chevron", () => {
  let r!: ReturnType<typeof create>;
  act(() => {
    r = create(
      <CardPolicyProvider value={createCardPolicy()}>
        <ToolChip
          cardKey="k"
          seg={
            {
              kind: "tool",
              id: "t1",
              name: "mcp__fused__request_secret",
              status: "ok",
              input: { label: "sudo password", reason: "r" },
              output: "Saved to /run/x/abc. The file",
            } as unknown as ToolSegment
          }
        />
      </CardPolicyProvider>,
    );
  });
  mounted.push(r);
  expect(textOf(r.toJSON() as Json)).toContain("sudo password · Saved privately");
  expect(find(r, (n) => n.type === "button")).toHaveLength(0);
  const classes = (n: { props: unknown }) => String((n.props as Props).className ?? "").split(/\s+/);
  expect(find(r, (n) => classes(n).includes("row-chev"))).toHaveLength(0);
  // An empty slot holds the chevron column so its stamp lines up with clickable rows.
  expect(find(r, (n) => classes(n).includes("row-chev-slot"))).toHaveLength(1);
});
