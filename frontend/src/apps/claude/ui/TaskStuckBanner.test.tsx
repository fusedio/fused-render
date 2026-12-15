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
function mount(t: Task, extra: Record<string, unknown> = {}) {
  let r!: ReactTestRenderer;
  act(() => { r = create(createElement(TaskStuckBanner, { task: t, ...extra })); });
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

  // D1695 (QA tasks2-1): a usage-limited task had two different Retry buttons —
  // the row's "Retry now" continued the run, the banner's "Retry" resent the
  // message. The banner's press is now the row's: same label, same call.
  test("a usage-limited task offers Retry now, the row's continue, never a resend", async () => {
    const limited = task("lim", { blocked_reason: "usage_limit", resumes_at: 0 });
    const pressed: string[] = [];
    const { r } = mount(limited, { onLimitRetry: async () => { pressed.push("continue"); return ""; } });
    expect(words(r)).toEqual(["Retry now", "Mark as archived"]);
    expect(buttons(r)[0].props.title).toContain("where it stopped");
    await act(async () => { await buttons(r)[0].props.onClick(); await new Promise((ok) => setTimeout(ok, 0)); });
    expect(pressed).toEqual(["continue"]);
  });

  test("and says what happened, when it resets, and what the button does", () => {
    const limited = task("lim", { blocked_reason: "usage_limit", resumes_at: 0 });
    // The CLI's placeholder (`|9999999999`) is no time: said plainly.
    const unknown = mount(limited, { limitResetsAt: 9999999999 }).r;
    const lines = unknown.root.findAll((n) => typeof n.props.className === "string" && n.props.className.startsWith("stuck-banner-"));
    const text = lines.map((n) => n.props.children).filter((c) => typeof c === "string").map((t: string) => t.replace(/\u00a0/g, " "));
    expect(text).toContain("Usage limit reached \u00b7 reset time unknown");
    expect(text.some((t) => /^Retry now continues this task where it stopped/.test(t))).toBe(true);
    expect(text.join(" ")).not.toContain("9999999999");
  });

  test("a note from the server (the continue could not go this second) is said in the banner", async () => {
    const limited = task("lim", { blocked_reason: "usage_limit" });
    const { r } = mount(limited, { onLimitRetry: async () => "already retrying — the continue is running now" });
    await act(async () => { await buttons(r)[0].props.onClick(); await new Promise((ok) => setTimeout(ok, 0)); });
    const line = r.root.find((n) => typeof n.props.className === "string" && n.props.className.includes("stuck-banner-line"));
    expect(line.props.children).toBe("already retrying — the continue is running now");
    expect(words(r)).toEqual(["Retry now", "Mark as archived"]);
  });
});
