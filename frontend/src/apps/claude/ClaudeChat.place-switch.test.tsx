// THE PANEL COMPOSER'S PLACE-SWITCH ROW, RENDERED (D1689, D1698): the right
// panel's chat stays on its task while the tab on the left moves. Another
// place → the row (`tone-place`); the same place, another part of it (a
// node, the whole canvas) → the same row (`tone-where`); the very thing the
// tab would start a task on → no row. "New task here" opens the tab's place
// with the box's words; "Switch back" is the door to the chat's own place. `switchToneOf` itself is covered in claude-rail-lib.test.ts.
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

const CLONE = "/u/.fused/canvas/unstable/user/c";
const SESSION = "sess-place-1";
// A chat on node udf_2 of canvas `c`, reached through a link named otherwise:
// its node is the server's stamp, not the target's leaf (CodeRabbit on #3012).
const nodeChat = {
  key: SESSION,
  session_id: SESSION,
  task_id: "TASK-101",
  title: "Tune udf_2",
  project: CLONE,
  target: "/u/links/my_udf.py",
  canvas: { env: "unstable", name: "c", file: "udf_2.py" },
  status: "in_progress",
} as unknown as Task;

async function mountChat(pageRoot: string | null, target: string | null, opened: string[], word: string | null = "Here", fallback = false) {
  seedSessionTask(nodeChat);
  const params = createMemoryParamsStore();
  let r!: ReturnType<typeof create>;
  await act(async () => {
    r = create(
      <ClaudeChat
        file={nodeChat.target as string}
        chatOnly
        compact={false}
        peek={false}
        autoFocus={false}
        params={params}
        initialSessionId={SESSION}
        placeInHead
        pageRoot={pageRoot}
        newTaskHere={{ word, fallback, target, open: (carry = "") => opened.push(`${target}|${carry}`) }}
      />,
    );
  });
  mounted.push(r);
  await act(async () => {
    await new Promise((done) => setTimeout(done, 20));
  });
  return r;
}
const row = (r: ReturnType<typeof create>): ReactTestInstance[] =>
  r.root.findAll((n) => typeof n.type === "string" && n.props["data-testid"] === "place-switch-row", { deep: true });
// All the string children under the row, joined: what the row reads as.
const textOf = (n: ReactTestInstance): string =>
  n.children.map((c) => (typeof c === "string" ? c : textOf(c))).join("");
const tone = (r: ReturnType<typeof create>) => String(row(r)[0]?.props.className ?? "").match(/tone-(\w+)/)?.[1] ?? null;

test("another place than the tab's: the row, and New task here opens the tab's place", async () => {
  const opened: string[] = [];
  const r = await mountChat("folder:/u/Fused/GOES", "/u/Fused/GOES", opened);
  expect(row(r)).toHaveLength(1);
  expect(tone(r)).toBe("place");
  const text = textOf(row(r)[0]!);
  expect(text).toContain("Viewing");
  expect(text).toContain("Here");
  expect(text).toContain("Switch back");
  expect(text).toContain("New task here");
  expect(text).not.toContain("This task is for");
  expect(text).not.toContain("Create");
  expect(String(row(r)[0]!.props["aria-label"])).toStartWith("Viewing ");
  const door = row(r)[0]!.findAll((n) => n.type === "a" && String(n.props.className).includes("is-door"))[0]!;
  expect(String(door.props["aria-label"])).toStartWith("Switch back");
  const btn = row(r)[0]!.findAll((n) => n.type === "button" && String(n.props.className).includes("c-place-switch-new"))[0]!;
  act(() => btn.props.onClick());
  expect(opened).toEqual(["/u/Fused/GOES|"]);
});

test("a tab with no place of its own: no \"Viewing\", and the button reads \"New task\"", async () => {
  const r = await mountChat("folder:/u/Fused/GOES", "/u/Fused/GOES", [], null);
  expect(row(r)).toHaveLength(1);
  const text = textOf(row(r)[0]!);
  expect(text).not.toContain("Viewing");
  expect(String(row(r)[0]!.props["aria-label"])).not.toContain("Viewing");
  const btn = row(r)[0]!.findAll((n) => n.type === "button" && String(n.props.className).includes("c-place-switch-new"))[0]!;
  expect(textOf(btn)).toBe("New task");
});

test("a folder that is only the fallback: no \"Viewing\", and the button says where it lands", async () => {
  const r = await mountChat("folder:/u/Fused/GOES", null, [], "Fused", true);
  expect(row(r)).toHaveLength(1);
  const text = textOf(row(r)[0]!);
  expect(text).not.toContain("Viewing");
  expect(text).toContain("New task in Fused");
  expect(String(row(r)[0]!.props["aria-label"])).not.toContain("Viewing");
});

test("the same canvas, another part of it: the same row", async () => {
  const opened: string[] = [];
  // the whole canvas
  const whole = await mountChat("canvas:unstable:c", CLONE, opened);
  expect(tone(whole)).toBe("where");
  // another node
  const other = await mountChat("canvas:unstable:c", `${CLONE}/udf_1.py`, opened);
  expect(tone(other)).toBe("where");
});

test("the very node the chat is on: no row, though the target spells it through a link", async () => {
  const r = await mountChat("canvas:unstable:c", `${CLONE}/udf_2.py`, []);
  expect(row(r)).toHaveLength(0);
});

// A NEW CHAT (no task yet) THAT KEPT ITS DRAFT while the tab moved within its
// place — an app's index.html home, the tab on its CLAUDE.md (Akshil,
// 2026-12-15): the same row too, read off the home's own target (D1698).
async function mountHome(file: string, pageRoot: string, target: string) {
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
        placeInHead
        pageRoot={pageRoot}
        newTaskHere={{ word: "say-hi/CLAUDE.md", target, open: () => {} }}
      />,
    );
  });
  mounted.push(r);
  await act(async () => {
    await new Promise((done) => setTimeout(done, 20));
  });
  return r;
}

test("a new chat's home on another file of the tab's folder: the row; on the tab's own file, none", async () => {
  const app = "/u/Fused/app/say-hi";
  const other = await mountHome(`${app}/index.html`, `folder:${app}`, `${app}/CLAUDE.md`);
  expect(tone(other)).toBe("where");
  const same = await mountHome(`${app}/CLAUDE.md`, `folder:${app}`, `${app}/CLAUDE.md`);
  expect(row(same)).toHaveLength(0);
});

test("the Switch back verb is a door to the chat's own folder, though it is the tab's place", async () => {
  const app = "/u/Fused/app/say-hi";
  const SID = "sess-folder-1";
  const folderChat = {
    key: SID,
    session_id: SID,
    task_id: "TASK-102",
    title: "Folder chat",
    project: app,
    target: app,
    status: "in_progress",
  } as unknown as Task;
  seedSessionTask(folderChat);
  let r!: ReturnType<typeof create>;
  await act(async () => {
    r = create(
      <ClaudeChat
        file={app}
        chatOnly
        compact={false}
        peek={false}
        autoFocus={false}
        params={createMemoryParamsStore()}
        initialSessionId={SID}
        placeInHead
        pageRoot={`file:${app}/index.html`}
        newTaskHere={{ word: "say-hi/index.html", target: `${app}/index.html`, open: () => {} }}
      />,
    );
  });
  mounted.push(r);
  await act(async () => {
    await new Promise((done) => setTimeout(done, 20));
  });
  expect(tone(r)).toBe("where");
  const pill = row(r)[0]!.findAll((n) => n.type === "a" && String(n.props.className).includes("place-tag"))[0];
  expect(pill).toBeDefined();
  expect(String(pill!.props.href)).toContain("say-hi");
});
