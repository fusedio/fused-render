// A red task's banner (D1668) belongs to its task: a chat that swaps tasks under
// one composer never shows the last task's press in flight. And Retry is offered
// exactly when the Board's Blocked → In Progress drop is.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { Task, TaskMessage } from "@platform/lib/api";

const { TaskStuckBanner } = await import("./TaskStuckBanner");
const { StuckBanner } = await import("@platform/ui/StuckBanner");

const realFetch = globalThis.fetch;
let release: (() => void) | null = null;
(globalThis as { fetch: unknown }).fetch = () =>
  new Promise<Response>((ok) => {
    release = () => ok(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } }));
  });
afterAll(() => { (globalThis as { fetch: unknown }).fetch = realFetch; });

const sent = (over: Partial<TaskMessage> = {}): TaskMessage => ({
  message_id: "MSG-001", kind: "scheduled", body: "pull the news", at: 1, ran_at: 1, state: "sent", unread: false,
  entry_id: "e1", template_id: "", turn: "done", anchor: "u1", ...over,
});
const task = (key: string, over: Partial<Task> = {}): Task => ({
  key, task_id: key, project: "/p", target: "/p", session_id: key, title: key, title_source: "ai", description: "",
  model: "", effort: "", status: "blocked", failed: true, live: false, unread: 0, last_active: 5, message_count: 1,
  messages: [sent()], ...over,
} as Task);

const mounted: ReactTestRenderer[] = [];
afterEach(() => { for (const r of mounted.splice(0)) act(() => r.unmount()); release = null; });
function mount(t: Task) {
  let r!: ReactTestRenderer;
  act(() => { r = create(createElement(TaskStuckBanner, { task: t })); });
  mounted.push(r);
  return { r, swap: (x: Task) => act(() => r.update(createElement(TaskStuckBanner, { task: x }))) };
}
const buttons = (r: ReactTestRenderer) => r.root.findAllByType("button");
const words = (r: ReactTestRenderer) => buttons(r).map((b) => String(b.props.children));

describe("TaskStuckBanner", () => {
  test("Retry is offered exactly when the drop is", () => {
    expect(words(mount(task("a")).r)).toEqual(["Retry", "Mark as archived"]);
    // Nothing that went and nothing waiting: the drop is not offered, nor Retry.
    expect(words(mount(task("b", { messages: [sent({ state: "cancelled" })] })).r)).toEqual(["Mark as archived"]);
  });

  test("keyed by its task: another task under the same chat never wears the last one's press", async () => {
    const { r, swap } = mount(task("a"));
    act(() => buttons(r)[1].props.onClick());
    expect(words(r)).toEqual(["Retry", "Archiving…"]);
    // Same status, same time — only the task differs.
    swap(task("b"));
    expect(words(r)).toEqual(["Retry", "Mark as archived"]);
    expect(buttons(r).every((b) => !b.props.disabled)).toBe(true);
    await act(async () => { release?.(); await new Promise((ok) => setTimeout(ok, 0)); });
    expect(words(r)).toEqual(["Retry", "Mark as archived"]);
  });

  // D1716: one Retry now — the chat's own press, never a second performer.
  test("a limit-paused task's Retry now is the chat's press, and absent without one", async () => {
    const limited = task("l", { blocked_reason: "usage_limit" });
    expect(words(mount(limited).r)).toEqual(["Mark as archived"]);
    let pressed = 0;
    let r!: ReactTestRenderer;
    act(() => {
      r = create(createElement(TaskStuckBanner, { task: limited, onLimitRetry: async () => { pressed += 1; return ""; } }));
    });
    mounted.push(r);
    expect(words(r)).toEqual(["Retry now", "Mark as archived"]);
    await act(async () => { buttons(r)[0].props.onClick(); });
    expect(pressed).toBe(1);
  });

  test("a refused Retry now keeps the banner and its controls (CodeRabbit #3062)", async () => {
    const limited = task("m", { blocked_reason: "usage_limit" });
    let r!: ReactTestRenderer;
    act(() => {
      r = create(createElement(TaskStuckBanner, { task: limited, onLimitRetry: async () => "Could not retry: offline" }));
    });
    mounted.push(r);
    await act(async () => { buttons(r)[0].props.onClick(); });
    expect(words(r)).toEqual(["Retry now", "Mark as archived"]);
  });

  test("a Retry the server took hands its note to the chat", async () => {
    const said: string[] = [];
    let r!: ReactTestRenderer;
    act(() => {
      r = create(createElement(TaskStuckBanner, { task: task("n"), onRetried: (note: string) => said.push(note) }));
    });
    mounted.push(r);
    act(() => buttons(r)[0].props.onClick());
    await act(async () => { release?.(); await new Promise((ok) => setTimeout(ok, 0)); });
    expect(said).toEqual([""]);
  });

  // D1717: a task the server's job will retry says so; one it skips does not.
  test("the line says it retries by itself only on a task the job takes", () => {
    const line = (t: Task) => mount(t).r.root.findByType(StuckBanner).props.line as string;
    expect(line(task("p"))).toBe("This task stopped with an error.");
    expect(line(task("q", { auto_retry: true }))).toBe("This task stopped with an error. Retries automatically.");
    expect(line(task("s", { blocked_reason: "usage_limit" }))).toBe("This task hit the usage limit.");
    expect(line(task("t", { blocked_reason: "usage_limit", auto_retry: true }))).toBe(
      "This task hit the usage limit. Retries automatically when usage is back.",
    );
    // The Retry button stays: a person may still press it.
    expect(words(mount(task("u", { auto_retry: true })).r)).toEqual(["Retry", "Mark as archived"]);
  });
});
