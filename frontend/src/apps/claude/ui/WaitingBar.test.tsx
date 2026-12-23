import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterEach, expect, test } from "bun:test";
import { act, create } from "react-test-renderer";

import type { PermissionRow } from "../protocol/types";
import { openCardIds } from "./Transcript";
import { openCardRows, WaitingBar, waitingKind, waitingSecretLabel } from "./WaitingBar";

const mounted: Array<ReturnType<typeof create>> = [];
function mount(el: React.ReactElement) {
  let r!: ReturnType<typeof create>;
  act(() => {
    r = create(el);
  });
  mounted.push(r);
  return r;
}
afterEach(() => {
  for (const r of mounted.splice(0)) act(() => r.unmount());
});

const row = (tool: string, decision: unknown = ""): PermissionRow =>
  ({ id: tool + decision, tool, input: {}, created_at: 0, decision, scope: "", mode: "" }) as unknown as PermissionRow;

test("kind is derived from the newest open row", () => {
  expect(waitingKind([])).toBeNull();
  expect(waitingKind([row("AskUserQuestion", "allow")])).toBeNull();
  expect(waitingKind([row("AskUserQuestion")])).toBe("question");
  expect(waitingKind([row("ExitPlanMode")])).toBe("plan");
  expect(waitingKind([row("AskUserQuestion"), row("Bash")])).toBe("permission");
});

test("jump button only with showJump, and it calls onJump", () => {
  let n = 0;
  const hidden = mount(<WaitingBar kind="plan" agentName="Claude" showJump={false} onJump={() => n++} />);
  expect(hidden.root.findAllByType("button").length).toBe(0);
  const shown = mount(<WaitingBar kind="plan" agentName="Claude" showJump onJump={() => n++} />);
  const btn = shown.root.findByType("button");
  expect(JSON.stringify(shown.toJSON())).toContain("Jump to plan");
  act(() => btn.props.onClick());
  expect(n).toBe(1);
});

test("card and bar share one open-row rule", () => {
  const rows = [row("AskUserQuestion", "allow"), row("Bash"), { ...row("Edit"), id: "" }, row("ExitPlanMode")];
  expect(openCardRows(rows).map((r) => r.tool)).toEqual(["Bash", "ExitPlanMode"]);
  expect(openCardIds(rows)).toBe(openCardRows(rows).map((r) => r.id).join(","));
  expect(waitingKind(rows)).toBe("plan");
});

const secret = (label: string): PermissionRow =>
  ({ ...row("request_secret"), input: { label, reason: "r" } }) as unknown as PermissionRow;

test("a pending secret ask is its own waiting kind and names what it asks for", () => {
  expect(waitingKind([secret("sudo password")])).toBe("secret");
  expect(waitingSecretLabel([secret("sudo password")])).toBe("sudo password");
  expect(waitingSecretLabel([secret("sudo password"), row("Bash")])).toBe("");
  expect(waitingSecretLabel([])).toBe("");
  const r = mount(<WaitingBar kind="secret" agentName="Claude" what="sudo password" showJump onJump={() => {}} />);
  const text = JSON.stringify(r.toJSON());
  expect(text).toContain("Waiting for your sudo password");
  expect(text).toContain("Jump to request");
  expect(text).not.toContain("approval");
});
