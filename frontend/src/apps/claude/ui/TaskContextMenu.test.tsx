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
