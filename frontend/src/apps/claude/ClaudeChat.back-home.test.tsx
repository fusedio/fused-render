// THE SIDE PANEL'S ← LANDS ON THE CHAT'S OWN HOME (D1718), RENDERED: an app
// folder's chat runs on the app's entry page, and ← opens the FOLDER's home
// (a panel switch through `onNavigate`); a chat already on its own home goes
// back in place, as before. `taskHomeTarget` itself is covered in
// shell/tasks-lib.test.ts.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, create, type ReactTestInstance } from "react-test-renderer";
import type { Task } from "@platform/lib/api";

const { ClaudeChat } = await import("./ClaudeChat");
const { resetFlagsForTests } = await import("./feature-flag");
const { createMemoryParamsStore } = await import("./params/store");
const { resetListingFeedForTests } = await import("@shell/tasksPulse");
const { seedSessionTask, resetSessionSeeds } = await import("./ui/useRecentTasks");

const realFetch = globalThis.fetch;
const jsonRes = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as unknown as Response;
beforeEach(() => {
  resetListingFeedForTests();
  resetSessionSeeds();
  (globalThis as { fetch: unknown }).fetch = async (input: unknown): Promise<Response> => {
    const url = String(typeof input === "string" ? input : (input as { url: string }).url);
    // The landing's long poll never answers (ClaudeChat.boot.test.tsx says why).
    if (url.startsWith("/api/tasks/changes")) return new Promise<Response>(() => {});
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
  resetSessionSeeds();
  (globalThis as { fetch: unknown }).fetch = realFetch;
});

const APP = "/u/Fused/app/demo";
const chatOn = (sid: string, target: string): Task =>
  ({
    key: sid,
    session_id: sid,
    task_id: "TASK-201",
    title: "A chat",
    project: APP,
    target,
    entry: target === APP ? `${APP}/index.html` : "",
    canvas: null,
    status: "done",
  }) as unknown as Task;

async function mountChat(task: Task, file: string, navigated: string[]) {
  seedSessionTask(task);
  const params = createMemoryParamsStore();
  let r!: ReturnType<typeof create>;
  await act(async () => {
    r = create(
      <ClaudeChat
        file={file}
        chatOnly
        compact={false}
        peek={false}
        autoFocus={false}
        params={params}
        initialSessionId={task.session_id as string}
        placeInHead
        pageRoot={`folder:${APP}`}
        onNavigate={(url) => navigated.push(url)}
      />,
    );
  });
  mounted.push(r);
  await act(async () => {
    await new Promise((done) => setTimeout(done, 20));
  });
  return r;
}
const back = (r: ReturnType<typeof create>): ReactTestInstance =>
  r.root.findAll(
    (n) => typeof n.type === "string" && String(n.props["aria-label"] ?? "").startsWith("Back to chats"),
    { deep: true },
  )[0]!;

test("an app folder's chat on its entry page: ← opens the folder's home", async () => {
  const navigated: string[] = [];
  const r = await mountChat(chatOn("sess-back-1", APP), `${APP}/index.html`, navigated);
  act(() => back(r).props.onClick());
  expect(navigated).toEqual(["/explorer/view/u/Fused/app/demo?_side=claude&session_id="]);
});

test("the chat's agent comes along", async () => {
  const navigated: string[] = [];
  const r = await mountChat({ ...chatOn("sess-back-2", APP), backend: "codex" } as Task, `${APP}/index.html`, navigated);
  act(() => back(r).props.onClick());
  expect(navigated).toEqual(["/explorer/view/u/Fused/app/demo?_side=claude&session_id=&backend=codex"]);
});

test("a chat already on its own home: ← goes back in place, no panel switch", async () => {
  const navigated: string[] = [];
  const file = `${APP}/index.html`;
  const r = await mountChat(chatOn("sess-back-3", file), file, navigated);
  await act(async () => {
    back(r).props.onClick();
    await new Promise((done) => setTimeout(done, 20));
  });
  expect(navigated).toEqual([]);
});

const PROFILE = "/ws/browser/Personal";
const SITE = `${PROFILE}/reddit.com.fusedsite`;
const webChat = (sid: string, target: string): Task =>
  ({ ...chatOn(sid, target), project: PROFILE, web: { profile: "bp_1", site: "reddit.com" } }) as unknown as Task;

test("a web chat: ← opens its profile's home on its site (D1816)", async () => {
  for (const [sid, file] of [["sess-back-4", PROFILE], ["sess-back-5", SITE]] as const) {
    const navigated: string[] = [];
    const r = await mountChat(webChat(sid, SITE), file, navigated);
    act(() => back(r).props.onClick());
    expect(navigated).toEqual([
      `/explorer/view${PROFILE}?_side=claude&session_id=&web_site=${encodeURIComponent(SITE)}`,
    ]);
  }
});
