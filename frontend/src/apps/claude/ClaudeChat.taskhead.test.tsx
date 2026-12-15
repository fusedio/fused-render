// THE CHAT'S OWN HEAD ON THE SHARED CHASSIS (shell/TaskHead; design.md "One
// task head, everywhere"). A full chat draws ONE `TaskHead` where the
// `.c-anntools` strip and the identity line were: the hide-pane × leading the
// landing, ← Back to chats leading a chat (the × before it where the pane has
// no other close), the chat's ⋮ at the end.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, create, type ReactTestInstance } from "react-test-renderer";

const { ClaudeChat } = await import("./ClaudeChat");
const { resetFlagsForTests } = await import("./feature-flag");
const { createMemoryParamsStore } = await import("./params/store");
const { resetListingFeedForTests } = await import("@shell/tasksPulse");

const realFetch = globalThis.fetch;
const jsonRes = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as unknown as Response;
beforeEach(() => {
  resetListingFeedForTests();
  (globalThis as { fetch: unknown }).fetch = async (input: unknown): Promise<Response> => {
    const url = String(typeof input === "string" ? input : (input as { url: string }).url);
    // The landing's long poll never answers (ClaudeChat.boot.test.tsx says why).
    if (url.startsWith("/api/tasks/changes")) return new Promise<Response>(() => {});
    if (url.startsWith("/api/fs/stat")) {
      return jsonRes({ path: "/w/p", is_dir: true, templates: [{ mode: "claude", path: "/w/p/.claude/template.html" }] });
    }
    if (url === "/api/tasks") return jsonRes({ tasks: [] });
    if (url === "/api/schedule") return jsonRes({ entries: [] });
    if (url.startsWith("/api/claude-sessions/history")) return jsonRes({ turns: [] });
    return jsonRes({});
  };
});
const mounted: Array<ReturnType<typeof create>> = [];
afterEach(() => {
  for (const r of mounted.splice(0)) act(() => r.unmount());
  resetFlagsForTests();
  (globalThis as { fetch: unknown }).fetch = realFetch;
});

const baseProps = { file: "/w/p", chatOnly: true, compact: false, peek: false, autoFocus: false } as const;

async function settle(ms = 20): Promise<void> {
  await act(async () => {
    await new Promise((done) => setTimeout(done, ms));
  });
}
async function mountChat(extra: Record<string, unknown> = {}, nodeMock?: (el: { type: unknown; props: Record<string, unknown> }) => unknown) {
  const params = createMemoryParamsStore();
  let r!: ReturnType<typeof create>;
  await act(async () => {
    r = create(
      <ClaudeChat {...baseProps} params={params} {...extra} />,
      nodeMock ? { createNodeMock: nodeMock } : undefined,
    );
  });
  mounted.push(r);
  await settle();
  return r;
}
const hosts = (r: ReturnType<typeof create>, pick: (n: ReactTestInstance) => boolean) =>
  r.root.findAll((n) => typeof n.type === "string" && pick(n), { deep: true });
const byClass = (r: ReturnType<typeof create>, cls: string) =>
  hosts(r, (n) => String(n.props.className ?? "").split(/\s+/).includes(cls));
const byLabel = (r: ReturnType<typeof create>, label: string) => hosts(r, (n) => n.props["aria-label"] === label);

test("the landing: one shared head — the hide-pane × in the lead, the ⋮ at the end, no strip", async () => {
  let hid = 0;
  const r = await mountChat({ annotateTarget: () => null, onHidePane: () => (hid += 1) });
  expect(byClass(r, "task-head")).toHaveLength(1);
  expect(byClass(r, "c-anntools")).toHaveLength(0);
  const lead = byClass(r, "task-head-lead")[0]!;
  expect(lead.props["aria-label"]).toBe("Hide the Claude panel");
  act(() => lead.props.onClick());
  expect(hid).toBe(1);
  // No ← on the landing: there is no chat to leave.
  expect(byLabel(r, "Back to chats")).toHaveLength(0);
  expect(byClass(r, "task-head-kebab")).toHaveLength(1);
  expect(byClass(r, "c-kebab")).toHaveLength(1);
});

test("a chat: ← Back to chats leads, the pane's × stays before it, no identity line of the chat's own", async () => {
  const r = await mountChat({ onHidePane: () => {}, initialSessionId: "sess-abc12345" });
  const acts = byClass(r, "task-head-acts")[0]!;
  const buttons = acts.findAll((n) => n.type === "button");
  expect(buttons.map((b) => b.props["aria-label"])).toEqual(["Hide the Claude panel", "Back to chats"]);
  expect(byClass(r, "c-topbar")).toHaveLength(0);
  expect(byClass(r, "c-anntools")).toHaveLength(0);
  expect(byClass(r, "c-kebab")).toHaveLength(1);
});

test("a host peek keeps the host's head: no shared head of the chat's own", async () => {
  const r = await mountChat({ peek: true, initialSessionId: "sess-abc12345" });
  expect(byClass(r, "task-head")).toHaveLength(0);
});

test("a chat with no task row yet: the tool's own line — mark, agent, target, session — as the Topbar said it", async () => {
  const r = await mountChat({ initialSessionId: "sess-abc12345" });
  await settle(40);
  const line = byClass(r, "c-tb-fallback");
  expect(line).toHaveLength(1);
  expect(byClass(r, "c-tb-title")[0]!.children).toEqual(["Claude"]);
  expect(byClass(r, "c-tb-file")[0]!.children).toEqual(["p"]);
  expect(byClass(r, "c-session")[0]!.children).toEqual(["sess-abc"]);
  // The seats sit in the box the chat measures to fold their words.
  expect(byClass(r, "task-head-seats")).toHaveLength(1);
});
