// The right-click face of the task menu (Kebab `useTaskMenu`, drawn by
// `TaskContextMenu`): its host may let it go only once `idle` — and a run
// parked on a card asks before Archive, so the ask must hold it up too.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterEach, expect, test } from "bun:test";
import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { TaskMenuRow } from "./Kebab";

const { useTaskMenu, primeTaskMenu, forgetTaskCaches } = await import("./Kebab");

const SID = "sess-needs-attention-1";
let renderers: ReactTestRenderer[] = [];
afterEach(() => {
  for (const r of renderers) act(() => r.unmount());
  renderers = [];
  forgetTaskCaches(SID);
});

function harness() {
  let menu!: ReturnType<typeof useTaskMenu>;
  function Probe() {
    menu = useTaskMenu({ file: "/tmp/x", sessionId: SID, running: false, asking: true }, true);
    return menu.dialogs as never;
  }
  let r!: ReactTestRenderer;
  act(() => {
    r = create(createElement(Probe));
  });
  renderers.push(r);
  return { r, get: () => menu };
}

const row = (rows: TaskMenuRow[], id: string) =>
  rows.find((x): x is Exclude<TaskMenuRow, "separator"> => x !== "separator" && x.id === id);

test("Archive on a task waiting on a card asks first, and the menu's host is held until the ask goes", () => {
  primeTaskMenu(SID, { archived: false, running: false, taskId: "T1" });
  const { r, get } = harness();
  expect(get().open).toBe(true);
  expect(get().idle).toBe(false);
  const archive = row(get().rows, "archive");
  expect(archive?.disabled).toBe(false);
  // ContextMenu's own order: the menu shuts, then the row runs.
  act(() => {
    get().onOpenChange(false);
    archive!.onClick!();
  });
  expect(get().open).toBe(false);
  const ask = r.root.findAllByProps({ title: "Archive task" });
  expect(ask.length).toBeGreaterThan(0);
  expect(get().idle).toBe(false);
  act(() => ask[0]!.props.onCancel());
  expect(r.root.findAllByProps({ title: "Archive task" }).length).toBe(0);
  expect(get().idle).toBe(true);
});

test("the rail's rows lead the menu, most used first; filing stays last (owner, 2026-12-11)", () => {
  primeTaskMenu(SID, { archived: false, running: false, taskId: "T1" });
  let menu!: ReturnType<typeof useTaskMenu>;
  const noop = () => {};
  function Probe() {
    menu = useTaskMenu(
      {
        file: "/tmp/x",
        sessionId: SID,
        running: false,
        openChat: noop,
        favourite: { on: true, onToggle: noop },
        unread: { on: false, onToggle: noop },
      },
      true,
    );
    return menu.dialogs as never;
  }
  let r!: ReactTestRenderer;
  act(() => {
    r = create(createElement(Probe));
  });
  renderers.push(r);
  const ids = menu.rows.map((x) => (x === "separator" ? "|" : x.id));
  expect(ids.slice(0, 4)).toEqual(["open-chat", "favourite", "read", "|"]);
  expect(ids.slice(-2)).toEqual(["archive", "delete"]);
  expect(row(menu.rows, "favourite")?.label).toBe("Remove from favourites");
  expect(row(menu.rows, "read")?.label).toBe("Mark as unread");
});

test("Archive on a Done task still holding a live background job asks first (the rail head's rule)", () => {
  primeTaskMenu(SID, { archived: false, running: false, taskId: "T1" });
  const job = { count: 1, run_id: "r", jobs: [{ id: "j", title: "" }] };
  let menu!: ReturnType<typeof useTaskMenu>;
  function Probe() {
    menu = useTaskMenu(
      { file: "/tmp/x", sessionId: SID, running: false, archiveFacts: { status: "done", background_jobs: job } },
      true,
    );
    return menu.dialogs as never;
  }
  let r!: ReactTestRenderer;
  act(() => {
    r = create(createElement(Probe));
  });
  renderers.push(r);
  act(() => {
    menu.onOpenChange(false);
    row(menu.rows, "archive")!.onClick!();
  });
  expect(r.root.findAllByProps({ title: "Archive task" }).length).toBeGreaterThan(0);
});

// EVERY TASK MENU HAS THE READ ROW (D1693): a host that hands none in (the
// panel's chat, a chat page, the Tasks page's panel) gets it off the pulse,
// by the chat's session, and its press is the one read action.
test("with no read row handed in, the menu finds the task in the pulse and offers its mark both ways", async () => {
  const { publishTasks } = await import("@shell/tasksPulse");
  const calls: { url: string; body: unknown }[] = [];
  const realFetch = globalThis.fetch;
  const pulseRow = (unread: number) => ({
    key: "task-k", session_id: SID, unread, status: "done", last_active: 0, happened_at: 1, happened_count: 2,
    project: "/tmp", task_id: "T1", title: "t", target: "/tmp/x",
  });
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : null });
    // Only the read answers; the pulse's own poll never settles, so the rows
    // are the ones published here (useTaskStatusNotify.test's stub).
    if (!String(url).includes("/api/tasks/read")) return new Promise<Response>(() => {});
    return new Response(JSON.stringify({ ok: true, unread: 1 }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    primeTaskMenu(SID, { archived: false, running: false, taskId: "T1" });
    publishTasks([pulseRow(1)] as never);
    let menu!: ReturnType<typeof useTaskMenu>;
    function Probe() {
      menu = useTaskMenu({ file: "/tmp/x", sessionId: SID, running: false }, true);
      return menu.dialogs as never;
    }
    let r!: ReactTestRenderer;
    act(() => {
      r = create(createElement(Probe));
    });
    renderers.push(r);
    expect(row(menu.rows, "read")?.label).toBe("Mark as read");
    act(() => publishTasks([pulseRow(0)] as never));
    expect(row(menu.rows, "read")?.label).toBe("Mark as unread");
    await act(async () => {
      row(menu.rows, "read")!.onClick!();
      await new Promise((res) => setTimeout(res, 0));
    });
    expect(calls.some((c) => c.url.includes("/api/tasks/read") && (c.body as { unread?: boolean })?.unread === true)).toBe(true);
    act(() => r.unmount());
    renderers = renderers.filter((x) => x !== r);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a menu with no session (the landing) has no read row", () => {
  let menu!: ReturnType<typeof useTaskMenu>;
  function Probe() {
    menu = useTaskMenu({ file: "/tmp/x", sessionId: "", running: false, landing: true }, true);
    return menu.dialogs as never;
  }
  let r!: ReactTestRenderer;
  act(() => {
    r = create(createElement(Probe));
  });
  renderers.push(r);
  expect(row(menu.rows, "read")).toBeUndefined();
});
