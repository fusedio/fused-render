// THE LANDING PAGE'S OTHER TWO LISTS, which shipped as placeholders and had to
// be ported for real (Akshil, 2026-09-08, #3: "snapshots and artifacts lists
// are EMPTY in native — legacy shows them").
//
// Two things are pinned here, and they are the two the placeholders could not
// have: the rows really render from the shapes `artifacts.py` and
// `file_history.py` hand back, and the labels a row wears are the template's
// own — `artLabel`'s fallback chain, `snapDeltaLabel`'s two shapes, the
// per-session run grouping that stops a second chain's "v2" reading as a
// duplicate row.

import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterEach, expect, test } from "bun:test";
import { act, create, type ReactTestRendererJSON } from "react-test-renderer";

import type { Task } from "@platform/lib/api";
import type { Artifact } from "../protocol/artifacts";
import type { SnapshotVersion, SnapshotsTimeline } from "../protocol/types";

// DYNAMIC, after the shim above has run: `Lists` reaches
// `@platform/lib/router` through the recent rows' link builder, and that module
// reads `location` at import time (see testDomShim's own note). A static import
// is hoisted above the shim call and the suite then only passes when some other
// file in the run happened to install it first.
const { artLabel, artLocalPath, artOpenHref } = await import(
  "../protocol/artifacts"
);
const { snapAgo, snapDeltaLabel, snapRuns, snapVersionLabel } = await import(
  "../protocol/snapshots"
);
const { Lists } = await import("./Lists");
const { TaskRowItem } = await import("@shell/ScheduleTaskViews");
type ListsProps = import("./Lists").ListsProps;
const { listTabKey, nextTab, rememberedTab, resetRememberedTab } = await import(
  "./lists-visibility"
);
const { sessionTitle: rowsSessionTitle, taskInPane, taskPane } =
  await import("./list-rows");
const { resetSessionSeeds, sessionSeed } = await import("./useRecentTasks");
const { sessionTitle: protoSessionTitle } = await import("../protocol/history");

const mounted: Array<ReturnType<typeof create>> = [];
function mount(
  el: React.ReactElement,
  opts?: Parameters<typeof create>[1],
) {
  let r!: ReturnType<typeof create>;
  act(() => {
    r = create(el, opts);
  });
  mounted.push(r);
  return r;
}
afterEach(() => {
  for (const r of mounted.splice(0)) act(() => r.unmount());
  // The selected tab is PAGE-scoped by design (T:18260-18265), so it outlives
  // every renderer in this file and has to be put back by hand.
  resetRememberedTab();
});

type Json = ReactTestRendererJSON;
function all(root: Json | null, cls: string): Json[] {
  const out: Json[] = [];
  const walk = (n: Json | string | null) => {
    if (!n || typeof n === "string") return;
    const c = String((n.props as { className?: string }).className ?? "");
    if (c.split(/\s+/).includes(cls)) out.push(n);
    for (const k of n.children ?? []) walk(k as Json);
  };
  walk(root);
  return out;
}
function text(n: Json | string | null): string {
  if (!n) return "";
  if (typeof n === "string") return n;
  return (n.children ?? []).map((k) => text(k as Json)).join("");
}

// ---- artifacts -------------------------------------------------------------

test("an artifact row is named by its title, then its basename, then its url", () => {
  expect(artLabel({ remote_url: "u", title: "Update Signals" })).toBe(
    "Update Signals",
  );
  // A publish that let the page's own <title> name it echoes back no title, and
  // an untitled row is worse than a filename (T:18495).
  expect(artLabel({ remote_url: "u", file_path: "/a/b/report.html" })).toBe(
    "report.html",
  );
  expect(artLabel({ remote_url: "https://x/y" })).toBe("https://x/y");
});

test("the row's own press opens the LOCAL file, and only when it is really there", () => {
  const there: Artifact = {
    remote_url: "u",
    file_path: "/a/b c.html",
    exists: true,
  };
  expect(artLocalPath(there)).toBe("/a/b c.html");
  expect(artOpenHref("/a/b c.html")).toBe("/explorer/view/a/b%20c.html");
  // `exists: null` is a mount-backed path the server refuses to stat, where the
  // hosted page is the one door that cannot hang (T:18521-18526).
  expect(artLocalPath({ remote_url: "u", file_path: "/a", exists: null })).toBe(
    null,
  );
  expect(artLocalPath({ remote_url: "u", exists: true })).toBe(null);
});

test("only a DRIVE-LETTER path has its backslashes rewritten", () => {
  expect(artOpenHref("C:\\x\\y.html")).toBe("/explorer/view/C%3A/x/y.html");
  // A backslash is a legal POSIX filename char and must round-trip (T:18485).
  expect(artOpenHref("/a/we\\ird.html")).toBe("/explorer/view/a/we%5Cird.html");
});

const ART: Artifact[] = [
  {
    remote_url: "https://claude.ai/code/artifact/1",
    file_path: "/repo/out.html",
    title: "Update Signals",
    favicon: "🔔",
    exists: true,
    updated_at: Date.now() / 1000 - 3600,
  },
  {
    remote_url: "https://claude.ai/code/artifact/2",
    file_path: "/repo/second.html",
    exists: false,
    created_at: Date.now() / 1000 - 90000,
  },
];

/** ONE PAST CHAT, as the row now takes it: a task about this pane's own file,
 *  with a session to open. The shapes the Recent list draws are `/api/tasks`'s,
 *  not the `sessions` action's (.claude-design/design.md §B). */
function chat(id: string, over: Partial<Task> = {}): Task {
  return {
    key: id,
    task_id: id.toUpperCase(),
    project: "/repo",
    target: "/repo/x.py",
    session_id: id,
    title: "hello",
    title_source: "message",
    description: "",
    status: "done",
    unread: 0,
    message_count: 1,
    last_active: Date.now() / 1000,
    ...over,
  } as Task;
}

test("the Artifacts list draws a row per published page, favicon and all", () => {
  const r = mount(
    <Lists file="/repo/x.md" recent={[]} artifacts={ART} onOpen={() => {}} />,
  );
  const json = r.toJSON() as Json;
  const rows = all(json, "c-art-row");
  expect(rows.length).toBe(2);
  expect(text(all(json, "c-art-title")[0])).toBe("Update Signals");
  expect(text(all(json, "c-art-ic")[0])).toBe("🔔");
  // The globe is the ONE place the hosted page opens (T:18535).
  expect(
    (all(json, "c-art-go")[0].props as { href: string }).href,
  ).toBe("https://claude.ai/code/artifact/1");
  // An untitled row falls back to the basename, and the "◻" stands in for a
  // publish that stated no favicon.
  expect(text(all(json, "c-art-title")[1])).toBe("second.html");
  expect(text(all(json, "c-art-ic")[1])).toBe("◻");
});

test("with one list there is no tab bar, and the count sits on the heading", () => {
  const r = mount(
    <Lists file="/repo/x.md" recent={[]} artifacts={ART} onOpen={() => {}} />,
  );
  const json = r.toJSON() as Json;
  // A tab bar with one tab is a label pretending to be a control (T:3311).
  expect(all(json, "c-list-tab").length).toBe(0);
  expect(text(all(json, "c-head")[0])).toBe("Artifacts· 2");
});

// ---- snapshots -------------------------------------------------------------

function ver(over: Partial<SnapshotVersion>): SnapshotVersion {
  return {
    id: "s1@v1",
    session: "s1",
    version: 1,
    existed: true,
    path: null,
    mtime: Date.now() / 1000 - 600,
    size: 10,
    lines: 3,
    differs: true,
    added: 2,
    removed: 1,
    exact: true,
    ...over,
  };
}

function timeline(versions: SnapshotVersion[]): SnapshotsTimeline {
  return {
    file: "/repo/x.py",
    hash: "abc",
    available: true,
    writable: true,
    writable_reason: "",
    current: { exists: true, size: 10, lines: 3 },
    versions,
    position: versions[0]?.id ?? null,
    revert: null,
    offer: true,
    offer_reason: "",
    at_earliest: false,
    unconfirmed: false,
    blocking: [],
    enriched: false,
    unique_current: false,
    skipped: [],
    note: "",
  };
}

test("an INEXACT delta renders as ONE signed term, never as a pair", () => {
  // `_delta`'s cheap branch is a NET, so at most one side can be non-zero and a
  // pair would print a "+0" that is arithmetic rather than measurement
  // (T:18672-18709).
  expect(snapDeltaLabel(ver({ exact: false, added: 43, removed: 0 }))).toEqual([
    { text: "~+43", tone: "plus" },
  ]);
  expect(snapDeltaLabel(ver({ exact: false, added: 0, removed: 43 }))).toEqual([
    { text: "~−43", tone: "minus" },
  ]);
  // Same line COUNT, different bytes: the net has nothing to report, so the
  // honest thing is the one fact it does establish.
  expect(snapDeltaLabel(ver({ exact: false, added: 0, removed: 0 }))).toEqual([
    { text: "changed", tone: "plain" },
  ]);
});

test("an EXACT delta is a pair, and the other three answers are their own words", () => {
  expect(snapDeltaLabel(ver({ added: 5, removed: 2 })).map((p) => p.text)).toEqual(
    ["+5", " ", "−2"],
  );
  expect(snapDeltaLabel(ver({ existed: false }))[0].text).toBe("did not exist");
  expect(snapDeltaLabel(ver({ differs: false }))[0].text).toBe("on disk now");
  expect(
    snapDeltaLabel(ver({ added: null as unknown as number }))[0].text,
  ).toBe("binary");
});

test("a checkpoint with no usable number wears a dash, never an invented v0", () => {
  expect(snapVersionLabel(ver({ version: 3 }))).toBe("v3");
  expect(snapVersionLabel(ver({ version: 0 }))).toBe("—");
});

test("snapAgo says 'time unknown' rather than inventing a moment", () => {
  expect(snapAgo(0)).toBe("time unknown");
  const now = Date.now();
  expect(snapAgo(now / 1000 - 30, now)).toBe("just now");
  expect(snapAgo(now / 1000 - 7200, now)).toBe("2h ago");
});

test("runs are CONTIGUOUS, so a session that came back gets two headings", () => {
  const runs = snapRuns([
    ver({ id: "a@v2", session: "a", version: 2 }),
    ver({ id: "b@v1", session: "b", version: 1 }),
    ver({ id: "a@v1", session: "a", version: 1 }),
  ]);
  // NOT a group-by: `_locate` walks the merged timeline positionally, so this
  // may only insert boundaries (T:18827-18845).
  expect(runs.map((r) => [r.session, r.versions.length])).toEqual([
    ["a", 1],
    ["b", 1],
    ["a", 1],
  ]);
});

test("the snapshots panel draws one box per run, the position marked", () => {
  const t = timeline([
    ver({ id: "a@v2", session: "a", version: 2, differs: false }),
    ver({ id: "a@v1", session: "a", version: 1 }),
    ver({ id: "b@v1", session: "b", version: 1 }),
  ]);
  const r = mount(
    <Lists
      file="/repo/x.py"
      recent={[]}
      artifacts={[]}
      snaps={{
        timeline: t,
        failed: false,
        error: "",
        reload: () => {},
        adopt: () => {},
        settled: true,
      }}
      onOpen={() => {}}
    />,
  );
  const json = r.toJSON() as Json;
  expect(all(json, "c-snap-runbox").length).toBe(2);
  expect(all(json, "c-snap-row").length).toBe(3);
  // The dot answers exactly one question: where is disk right now (T:18779).
  expect(all(json, "c-snap-dot").map((n) => text(n))).toEqual(["●", "○", "○"]);
  expect(all(json, "c-snap-row")[0].props.className).toContain("is-here");
  // A chain with no name in the session list says only what is certain, and
  // puts the id beside the count (T:18869-18880).
  expect(text(all(json, "c-snap-run-sub")[1])).toBe("b · 1 checkpoint");
});

test("a FAILED snapshots read keeps its place in the block, holding the retry", () => {
  let reloaded = 0;
  const r = mount(
    <Lists
      file="/repo/x.py"
      recent={[]}
      artifacts={[]}
      snaps={{
        timeline: null,
        failed: true,
        error: "store unreadable",
        reload: () => {
          reloaded += 1;
        },
        adopt: () => {},
        settled: true,
      }}
      onOpen={() => {}}
    />,
  );
  const json = r.toJSON() as Json;
  // The panel is the one absence that stays, because the retry beside its label
  // is the only way back from it (T:19168-19174).
  const retry = all(json, "c-snapsretry")[0];
  expect(text(retry)).toBe("try again");
  act(() => (retry.props as { onClick: () => void }).onClick());
  expect(reloaded).toBe(1);
  expect(text(all(json, "c-snapsnote")[0])).toContain("store unreadable");
});

// A QUEUE ANSWER ON A RECENT ROW (Akshil QA, 2026-09-16: "the skip button does
// nothing"). A row's queue call is one request and two answers — the claim to
// paint until the server speaks (`onQueued`) and the re-read that fetches the
// truth (`onReload`) — and this list forwarded neither, so a press put a request
// on the wire and then had nothing to show for it until the next full listing,
// up to a poll later. The ⤒ that found this is gone (2026-09-21) and the two
// handles are not: Run now's own queued answer paints through the same pair.
test("a Recent row carries the queue's two handles", () => {
  const r = mount(
    <Lists
      file="/repo/x.py"
      recent={[chat("s1", { status: "queued", queue_position: 3 })]}
      artifacts={[]}
      onOpen={() => {}}
    />,
  );
  const rows = r.root.findAllByType(TaskRowItem);
  expect(rows.length).toBe(1);
  const props = rows[0].props as { onQueued?: unknown; onReload?: unknown };
  // The store behind both is the recents' own (`useRecentTasks`), and not state
  // in this component: it unmounts on the way into a chat, and a claim exists to
  // outlive exactly that.
  expect(typeof props.onQueued).toBe("function");
  expect(typeof props.onReload).toBe("function");
});

// ---- THE DISPATCHED ROW KEEPS ITS PLACE (Akshil QA, 2026-09-18) -------------
// A message waiting in a folder's line is listed as `pending:<entry>` and is
// re-keyed to its session id the beat the queue dispatches it. Keyed on that
// name, the row unmounted and a fresh one mounted in its place — the reader
// watched it blink out for a beat and come back running, worst of all on a task
// they had just skipped. `tasks-lib.taskListKeys` is the rule both this list and
// the Tasks page spend, and the flag is the whole of the gate.

/** The React key a row was actually rendered under. The test renderer keeps no
 *  public door to it, and the key is precisely the claim being made here: the
 *  same key across the handover IS "the row kept its DOM node". */
function rowKey(inst: unknown): string | null {
  return (inst as { _fiber?: { key?: string | null } })._fiber?.key ?? null;
}

const setQueueFlag = async (on: boolean) => {
  const { applyQueueFlagBroadcast, QUEUE_FLAG_BROADCAST_KEY } = await import(
    "../feature-flag"
  );
  applyQueueFlagBroadcast(QUEUE_FLAG_BROADCAST_KEY, JSON.stringify({ on }));
};

/** The same task, waiting in its folder's line and then running. One number,
 *  two names — the whole of the bug. */
const WAITING = chat("pending:e4", {
  key: "pending:e4",
  task_id: "TASK-052",
  session_id: "",
  status: "queued",
  queue_position: 1,
});
const RUNNING = chat("sess-4", { task_id: "TASK-052", status: "in_progress" });

test("a waiting row and the run it becomes are ONE list item, flag on", async () => {
  await setQueueFlag(true);
  try {
    const r = mount(
      <Lists file="/repo/x.py" recent={[WAITING]} artifacts={[]} onOpen={() => {}} />,
    );
    const before = rowKey(r.root.findByType(TaskRowItem));
    expect(before).toBe("TASK-052");
    act(() => {
      r.update(
        <Lists file="/repo/x.py" recent={[RUNNING]} artifacts={[]} onOpen={() => {}} />,
      );
    });
    const rows = r.root.findAllByType(TaskRowItem);
    // One row, in place, now running — never two and never none.
    expect(rows.length).toBe(1);
    expect(rowKey(rows[0])).toBe(before);
    expect((rows[0].props as { task: Task }).task.status).toBe("in_progress");
  } finally {
    await setQueueFlag(false);
  }
});

test("a draft sharing the number keeps its own key, flag on", async () => {
  await setQueueFlag(true);
  try {
    // A number is respent when a rekey is refused (tasks-lib.cardKey's
    // incident), and a duplicate React key is what stopped the first attempt at
    // this fix from updating rows at all. Two rows, two keys, always.
    const draft = chat("draft:d1", {
      key: "draft:d1",
      task_id: "TASK-052",
      kind: "draft",
      session_id: "",
    });
    const r = mount(
      <Lists
        file="/repo/x.py"
        recent={[draft, RUNNING]}
        artifacts={[]}
        onFillDraft={() => {}}
        onOpen={() => {}}
      />,
    );
    const keys = r.root.findAllByType(TaskRowItem).map(rowKey);
    expect(keys).toEqual(["draft:d1", "TASK-052"]);
  } finally {
    await setQueueFlag(false);
  }
});

test("with the queue off every row is keyed on `task.key`, as before", () => {
  const r = mount(
    <Lists
      file="/repo/x.py"
      recent={[WAITING, RUNNING]}
      artifacts={[]}
      onOpen={() => {}}
    />,
  );
  expect(r.root.findAllByType(TaskRowItem).map(rowKey)).toEqual(["pending:e4", "sess-4"]);
});

test("two filled lists earn the tab bar; an empty one earns no tab", () => {
  const r = mount(
    <Lists
      file="/repo/x.py"
      recent={[chat("s1")]}
      artifacts={ART}
      snaps={{
        timeline: timeline([]),
        failed: false,
        error: "",
        reload: () => {},
        adopt: () => {},
        settled: true,
      }}
      onOpen={() => {}}
    />,
  );
  const json = r.toJSON() as Json;
  expect(all(json, "c-list-tab").map((n) => text(n))).toEqual([
    "Recent chats",
    "Artifacts",
  ]);
});

// ---- the tab bar's keyboard, its memory, and the gutters under it ----------

/** Two filled lists — the shape every test below needs, and the smallest one
 *  that earns a bar at all. */
const TABBED: Omit<ListsProps, "onOpen"> = {
  file: "/repo/x.py",
  recent: [chat("s1")],
  artifacts: ART,
  snaps: {
    timeline: timeline([]),
    failed: false,
    error: "",
    reload: () => {},
    adopt: () => {},
    settled: true,
  },
};

/** The rendered tabs, with the props the keyboard walk is driven through. */
function tabs(r: ReturnType<typeof create>) {
  return r.root
    .findAll(
      (n) =>
        typeof n.type === "string" &&
        !!(n.props as { "data-list-tab"?: string })["data-list-tab"],
    )
    .map((n) => ({
      name: (n.props as { "data-list-tab": string })["data-list-tab"],
      selected:
        (n.props as { "aria-selected"?: unknown })["aria-selected"] === true ||
        (n.props as { "aria-selected"?: unknown })["aria-selected"] === "true",
      keydown: (n.props as { onKeyDown(ev: unknown): void }).onKeyDown,
    }));
}

/** Which tab the handler moved the caret to, newest last. */
const focusedTabs: string[] = [];

function arrow(
  r: ReturnType<typeof create>,
  from: string,
  key: "ArrowRight" | "ArrowLeft",
): { prevented: boolean; stopped: boolean } {
  const tab = tabs(r).find((t) => t.name === from);
  if (!tab) throw new Error("no tab " + from);
  let prevented = false;
  let stopped = false;
  act(() =>
    tab.keydown({
      key,
      // Base UI's own tab handler runs alongside ours and reads the node back
      // off the event, so the synthetic press has to carry a stand-in for it.
      // Base UI's own tab handler runs alongside ours and reads the node back
      // off the event; ours walks from the node to the BAR (see Lists.tsx on
      // why it is not a ref), so the stand-in has to answer both.
      currentTarget: {
        getAttribute: () => null,
        closest: () => null,
        parentElement: {
          querySelector: (sel: string) => {
            const m = /data-list-tab="([^"]+)"/.exec(sel);
            return m ? { focus: () => focusedTabs.push(m[1]) } : null;
          },
        },
      },
      target: null,
      preventDefault: () => {
        prevented = true;
      },
      stopPropagation: () => {
        stopped = true;
      },
    }),
  );
  return { prevented, stopped };
}

test("ARROWS SELECT, not just focus, and they wrap over the shown tabs", () => {
  focusedTabs.length = 0;
  const r = mount(<Lists {...TABBED} onOpen={() => {}} />);
  expect(tabs(r).find((t) => t.selected)?.name).toBe("recent");

  // T:18332-18336 calls `selectListTab(next.name)` AND `focus()`. Base UI moves
  // focus on its own but does not activate on it, so the panel used to stay put.
  expect(arrow(r, "recent", "ArrowRight").prevented).toBe(true);
  expect(tabs(r).find((t) => t.selected)?.name).toBe("artifacts");
  expect(focusedTabs).toEqual(["artifacts"]);

  // WRAPPING: with two of three shown the pair still toggles (T:18330-18331).
  arrow(r, "artifacts", "ArrowRight");
  expect(tabs(r).find((t) => t.selected)?.name).toBe("recent");
  expect(focusedTabs).toEqual(["artifacts", "recent"]);

  // And the other way, from the same place.
  arrow(r, "recent", "ArrowLeft");
  expect(tabs(r).find((t) => t.selected)?.name).toBe("artifacts");
});

test("A HIDDEN TAB IS NOT A STOP: the empty snapshots list is walked past", () => {
  // `nextTab` is the function that knows which tabs are on the bar, and the
  // handler defers to it rather than to the DOM's own tab order.
  const counts = { recent: 2, artifacts: 1, snaps: 0, snapsFailed: false };
  expect(nextTab(counts, "recent", 1)).toBe("artifacts");
  expect(nextTab(counts, "artifacts", 1)).toBe("recent");
  // One tab is no walk at all — and the handler must then leave the key alone,
  // or the column loses its arrow-scroll.
  const lone = { recent: 2, artifacts: 0, snaps: 0, snapsFailed: false };
  expect(nextTab(lone, "recent", 1)).toBe(null);
});

test("THE SELECTED TAB SURVIVES ENTER-AND-BACK (T:18260-18265)", () => {
  const first = mount(<Lists {...TABBED} onOpen={() => {}} />);
  arrow(first, "recent", "ArrowRight");
  expect(tabs(first).find((t) => t.selected)?.name).toBe("artifacts");
  // `Lists` unmounts on the way INTO a chat — which is why component state
  // could never hold this.
  act(() => first.unmount());
  mounted.splice(mounted.indexOf(first), 1);
  expect(rememberedTab(listTabKey("/repo/x.py"))).toBe("artifacts");

  // Back.
  const back = mount(<Lists {...TABBED} onOpen={() => {}} />);
  expect(tabs(back).find((t) => t.selected)?.name).toBe("artifacts");
});

// THE MEMORY IS PER TARGET, not one variable for the document (batch review
// F3). P4-06's own premise is that native renders the cards wall, Peek and the
// split pane in ONE document, so a module-level `let` meant picking "Artifacts"
// in one tile changed what a DIFFERENT tile showed on its next landing — and it
// survived a target change too, which T's `listTab` (one page = one target)
// could not.
test("THE TAB MEMORY IS KEYED ON THE TARGET: another file answers for itself", () => {
  const a = mount(<Lists {...TABBED} onOpen={() => {}} />);
  arrow(a, "recent", "ArrowRight");
  expect(tabs(a).find((t) => t.selected)?.name).toBe("artifacts");

  // A SECOND TILE, same document, a different file. It has never been touched,
  // so it lands on "Recent chats" — the tile above must not have moved it.
  const b = mount(<Lists {...TABBED} file="/repo/other.py" onOpen={() => {}} />);
  expect(tabs(b).find((t) => t.selected)?.name).toBe("recent");
  // And the first tile is undisturbed by the second one mounting.
  expect(tabs(a).find((t) => t.selected)?.name).toBe("artifacts");

  // Each key holds its own answer.
  expect(rememberedTab(listTabKey("/repo/x.py"))).toBe("artifacts");
  expect(rememberedTab(listTabKey("/repo/other.py"))).toBe("recent");
  // The file is the whole key: there is one agent now, so no folder half.
});

test("a target CHANGE under one mount reads that target's own tab back", () => {
  const r = mount(<Lists {...TABBED} onOpen={() => {}} />);
  arrow(r, "recent", "ArrowRight");
  expect(tabs(r).find((t) => t.selected)?.name).toBe("artifacts");

  // T's variable could not do this: its scope is one page = one target, so a
  // target switch had nothing to carry across. Ours had one variable and
  // carried the wrong answer over.
  act(() => r.update(<Lists {...TABBED} file="/repo/other.py" onOpen={() => {}} />));
  expect(tabs(r).find((t) => t.selected)?.name).toBe("recent");
  // Back to the first target and its own selection returns.
  act(() => r.update(<Lists {...TABBED} onOpen={() => {}} />));
  expect(tabs(r).find((t) => t.selected)?.name).toBe("artifacts");
});

// A LOCKED BLOCK LOCKS THE ARROWS TOO (P4-23, batch review F7). The rows already
// refused activation; the arrows still moved `aria-selected` and swapped the
// visible panel, which is the same navigation by the keyboard — "the keyboard's
// copy" is exactly what P4-23 was filed to guard.
test("A LOCKED BLOCK REFUSES THE ARROW WALK (P4-23)", () => {
  const r = mount(<Lists {...TABBED} onOpen={() => {}} disabled />);
  expect(tabs(r).find((t) => t.selected)?.name).toBe("recent");

  const press = arrow(r, "recent", "ArrowRight");
  expect(tabs(r).find((t) => t.selected)?.name).toBe("recent");
  // Refused BEFORE the key test, so a locked bar swallows nothing: the column
  // keeps its arrow-scroll while the mode holds the reader.
  expect(press.prevented).toBe(false);
  expect(press.stopped).toBe(false);
  // And nothing was written to the page's memory either.
  expect(rememberedTab(listTabKey("/repo/x.py"))).toBe("recent");

  // The lock lifting gives the gesture straight back.
  act(() => r.update(<Lists {...TABBED} onOpen={() => {}} />));
  arrow(r, "recent", "ArrowRight");
  expect(tabs(r).find((t) => t.selected)?.name).toBe("artifacts");
});

// AND BASE UI'S OWN HANDLER IS TOLD TO STAY OUT (batch review F8). Its
// roving-focus arrow handler is bound on the SAME tab and does not promise to
// honour `defaultPrevented`, so without `stopPropagation` the press moved focus
// twice — ours to `next`, theirs one further — and the selected tab came apart
// from the focused one. The co-bound handler below stands in for Base UI's: it
// is what a real listener on the same node would do, and the contract pinned is
// that ours stops the event reaching it. (Base UI's real handler is browser
// verified; nothing in this runtime can mount it.)
test("THE ARROW STOPS PROPAGATING so Base UI does not walk it a second time", () => {
  focusedTabs.length = 0;
  const r = mount(<Lists {...TABBED} onOpen={() => {}} />);
  const press = arrow(r, "recent", "ArrowRight");
  expect(press.prevented).toBe(true);
  expect(press.stopped).toBe(true);
  // One move, not two.
  expect(focusedTabs).toEqual(["artifacts"]);

  // What `stopped` buys, spelled as the sibling listener it is for: a handler on
  // the same node only runs while the event is still propagating.
  const sibling: string[] = [];
  let propagating = true;
  const ours = tabs(r).find((t) => t.name === "artifacts")!.keydown;
  act(() =>
    ours({
      key: "ArrowRight",
      currentTarget: {
        getAttribute: () => null,
        closest: () => null,
        parentElement: {
          querySelector: (sel: string) => {
            const m = /data-list-tab="([^"]+)"/.exec(sel);
            return m ? { focus: () => focusedTabs.push(m[1]) } : null;
          },
        },
      },
      target: null,
      preventDefault: () => {},
      stopPropagation: () => {
        propagating = false;
      },
    }),
  );
  if (propagating) sibling.push("baseui-moved-focus-again");
  expect(sibling).toEqual([]);
});

test("a remembered tab whose list has since emptied falls back, never blank", () => {
  const first = mount(<Lists {...TABBED} onOpen={() => {}} />);
  arrow(first, "recent", "ArrowRight");
  act(() => first.unmount());
  mounted.splice(mounted.indexOf(first), 1);

  // Same page, a target with no published pages: "Artifacts" is remembered but
  // has no tab, so `computeLists` falls the selection back (T:18293-18317).
  const bare = mount(
    <Lists
      {...TABBED}
      artifacts={[]}
      snaps={{
        timeline: timeline([ver({ id: "v1" })]),
        failed: false,
        error: "",
        reload: () => {},
        adopt: () => {},
        settled: true,
      }}
      onOpen={() => {}}
    />,
  );
  const names = tabs(bare).map((t) => t.name);
  expect(names).not.toContain("artifacts");
  expect(tabs(bare).find((t) => t.selected)?.name).toBe(names[0]);
});

test("A MODE HOLDS THE READER: a locked block refuses the rows (P4-23)", () => {
  // T draws the ways out inert in CSS (`body.annlock #recentlist .chat-row` —
  // T:1467-1469, native's `.chat-root.annlock` rows in `ann.css`) AND guards
  // the opener in script, "the keyboard's copy" (T:18181). Native had both
  // halves and never handed `Home` the prop, so the script half was fed
  // `undefined` for the life of the view.
  const opened: string[] = [];
  const locked = mount(
    <Lists {...TABBED} onOpen={(id) => opened.push(id)} disabled />,
  );
  const row = taskRow(locked);
  act(() => (row.props as { onClick?(): void }).onClick?.());
  act(() =>
    (row.props as { onKeyDown(ev: { key: string }): void }).onKeyDown({
      key: "Enter",
    }),
  );
  expect(opened).toEqual([]);
  // AND NO LINK EITHER: a stretched `<a href>` would take ⌘-click, middle click
  // and "Open in new tab" out of the lock's reach entirely.
  expect(locked.root.findAll((n) => n.type === "a").length).toBe(0);

  // And unlocked it opens on either gesture — so the assertion above is about
  // the lock and not about a row that never worked.
  const free = mount(<Lists {...TABBED} onOpen={(id) => opened.push(id)} />);
  act(() => (taskRow(free).props as { onClick(): void }).onClick());
  expect(opened).toEqual(["s1"]);
});

/** The one task row the fixtures draw. `.tasks-row` is the Tasks page's own row
 *  (ScheduleTaskViews), which is what the Recent list renders now. */
function taskRow(r: ReturnType<typeof create>) {
  return r.root.find(
    (n) =>
      typeof n.type === "string" &&
      /(^| )tasks-row( |$)/.test(
        String((n.props as { className?: string }).className || ""),
      ),
  );
}

/** Every row on screen, not just the first — for the tests that care how
 *  MANY the list drew rather than which one. */
function taskRows(r: ReturnType<typeof create>) {
  return r.root.findAll(
    (n) =>
      typeof n.type === "string" &&
      /(^| )tasks-row( |$)/.test(
        String((n.props as { className?: string }).className || ""),
      ),
  );
}

test("a recent chat opens as a tab (both panes), like the rail — this pane or another", () => {
  // Akshil, 2026-12-22: a recent chat used to open in place when it was about
  // THIS pane's own file (T:18183-18197). Now it navigates both panes whichever
  // file it is about, so the panel's Recent chats match the left rail. Both rows
  // therefore wear a real stretched link (⌘-click / middle click are the
  // browser's own).
  const hops: string[] = [];
  const r = mount(
    <Lists
      {...TABBED}
      recent={[chat("s1"), chat("s2", { key: "s2", session_id: "s2", target: "/repo/other.py" })]}
      onOpen={() => {}}
      onNavigate={(u) => hops.push(u)}
    />,
  );
  const links = r.root.findAll((n) => n.type === "a");
  expect(links.length).toBe(2);
  const press = (id: string) => {
    const link = links.find((l) => String((l.props as { href: string }).href).includes(`session_id=${id}`))!;
    act(() =>
      (link.props as { onClick(e: unknown): void }).onClick({ preventDefault() {}, button: 0 }),
    );
  };
  press("s1"); // the chat about this pane still navigates (both sides)
  expect(hops.length).toBe(1);
  expect(hops[0]).toContain("session_id=s1");
  // `_pane=both` is the ask that makes the host open the file too, not only the
  // panel — the whole point of this press (WorkspaceHost openHref `both`).
  expect(hops[0]).toContain("_pane=both");
  expect(hops[0]).toContain("/explorer/view/repo/x.py");
  press("s2"); // one about another file hops to that file
  expect(hops.length).toBe(2);
  expect(hops[1]).toContain("/explorer/view/repo/other.py");
  expect(hops[1]).toContain("_pane=both");
});

test("a folder chat opens its folder on the left, not nothing", () => {
  // A chat whose target IS its project (taskPane answers "" for it): the place
  // the press carries is that folder, so the left side lands on the folder and
  // the ask to open both panes still rides (Akshil 2026-12-22).
  const hops: string[] = [];
  const r = mount(
    <Lists
      {...TABBED}
      recent={[chat("s3", { key: "s3", session_id: "s3", target: "/repo", project: "/repo" })]}
      onOpen={() => {}}
      onNavigate={(u) => hops.push(u)}
    />,
  );
  const link = r.root.findAll((n) => n.type === "a").find((l) => String((l.props as { href: string }).href).includes("session_id=s3"))!;
  act(() => (link.props as { onClick(e: unknown): void }).onClick({ preventDefault() {}, button: 0 }));
  expect(hops.length).toBe(1);
  expect(hops[0]).toContain("/explorer/view/repo?");
  expect(hops[0]).toContain("_pane=both");
});

test("without a navigator, a recent chat about this pane opens in place", () => {
  // The bare-panel fallback: no host to drive the main pane, so the session is
  // swapped in place as before.
  const opened: string[] = [];
  const r = mount(<Lists {...TABBED} recent={[chat("s1")]} onOpen={(id) => opened.push(id)} />);
  const rows = r.root.findAll(
    (n) =>
      typeof n.type === "string" &&
      /(^| )tasks-row( |$)/.test(String((n.props as { className?: string }).className || "")),
  );
  act(() => (rows[0].props as { onClick(): void }).onClick());
  expect(opened).toEqual(["s1"]);
  expect(r.root.findAll((n) => n.type === "a").length).toBe(0);
});

test("OPENING A CHAT CLEARS ITS RING, and says so to the server", async () => {
  // The same write `performOpen` makes for the Tasks page's own row and the
  // Board card: opening the thread is what clears it, and where it opens is not
  // the badge's business. Planted locally FIRST, because the press is leaving.
  const calls: Array<{ url: string; body: unknown }> = [];
  const realFetch = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (
    input: unknown,
    init?: { body?: unknown },
  ) => {
    calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) });
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, unread: 0 }),
    } as unknown as Response;
  };
  try {
    const r = mount(
      <Lists {...TABBED} recent={[chat("s1", { unread: 3 })]} onOpen={() => {}} />,
    );
    const ring = () =>
      r.root.find(
        (n) =>
          typeof n.type === "string" &&
          String((n.props as { className?: string }).className || "").includes(
            "schedule-ring",
          ),
      );
    expect(String(ring().props.className)).toContain("schedule-ring--unread");
    await act(async () => {
      (taskRow(r).props as { onClick(): void }).onClick();
    });
    // The row asks the server for ONE thing on a press. The claim is filtered
    // to the write rather than widened to "whatever the row happens to fetch",
    // so a read the row makes on mount can never be mistaken for the press's.
    const reads = calls.filter((c) => c.url === "/api/tasks/read");
    expect(reads.map((c) => c.url)).toEqual(["/api/tasks/read"]);
    expect(reads[0].body).toEqual({ key: "s1", all: true });
    // …and the ring is hollow on the row's own press, not on the next listing.
    expect(String(ring().props.className)).not.toContain("schedule-ring--unread");
  } finally {
    (globalThis as { fetch: unknown }).fetch = realFetch;
  }
});

test("A LATER BURST OF THE SAME SIZE RE-LIGHTS THE RING", async () => {
  // The optimistic clear is a VALUE comparison — "the listing still says N, and
  // N is what I just cleared" — because the borrowed row has no read set to diff
  // against. Left standing after the listing settles to 0 it goes on matching,
  // so three new messages behind a cleared three would read as the same clear
  // and the ring would stay hollow over unread work. Zero is the server
  // agreeing, and that is where the guess is dropped.
  const realFetch = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async () =>
    ({ ok: true, status: 200, json: async () => ({ ok: true, unread: 0 }) }) as unknown as Response;
  try {
    const r = mount(
      <Lists {...TABBED} recent={[chat("s1", { unread: 3 })]} onOpen={() => {}} />,
    );
    const lit = () =>
      String(
        r.root.find(
          (n) =>
            typeof n.type === "string" &&
            String((n.props as { className?: string }).className || "").includes(
              "schedule-ring",
            ),
        ).props.className,
      ).includes("schedule-ring--unread");
    const listing = async (unread: number) => {
      await act(async () => {
        r.update(
          <Lists {...TABBED} recent={[chat("s1", { unread })]} onOpen={() => {}} />,
        );
      });
    };

    expect(lit()).toBe(true);
    await act(async () => {
      (taskRow(r).props as { onClick(): void }).onClick();
    });
    // Hollow on the press itself, while the listing still says three.
    expect(lit()).toBe(false);
    // The server agrees, and the guess is no longer load-bearing.
    await listing(0);
    expect(lit()).toBe(false);
    // Three NEW messages, the same count as the clear. A stale `chatCleared`
    // would swallow exactly this.
    await listing(3);
    expect(lit()).toBe(true);
  } finally {
    (globalThis as { fetch: unknown }).fetch = realFetch;
  }
});

test("THE PANE'S OWN FILTER: folder panes match by project, file panes by target", () => {
  // .claude-design/design.md §B. One test either way — see `taskInPane`.
  const here = chat("s1");
  expect(taskInPane(here, "/repo/x.py")).toBe(true);
  expect(taskInPane(here, "/repo")).toBe(true);
  expect(taskInPane(here, "/repo/")).toBe(true);
  expect(taskInPane(here, "/repo/other.py")).toBe(false);
  expect(taskInPane(here, null)).toBe(false);
  // …and a task about the FOLDER itself belongs to the folder pane only.
  const folder = chat("s2", { target: "/repo" });
  expect(taskInPane(folder, "/repo")).toBe(true);
  expect(taskInPane(folder, "/repo/x.py")).toBe(false);
  // A project below the folder is listed there but is not its own: what keeps
  // such a draft off the folder's composer (ClaudeChat `onFillDraft`).
  const nested = chat("s3", { project: "/repo/app", target: "/repo/app" });
  expect(taskInPane(nested, "/repo")).toBe(false);
  // `taskPane` is "" for this pane's own chat and for a folder-scoped task,
  // which is what makes the press an in-place open rather than a hop.
  expect(taskPane(here, "/repo/x.py")).toBe("");
  expect(taskPane(folder, "/repo")).toBe("");
  expect(taskPane(here, "/repo")).toBe("/repo/x.py");
});

// ---- the property WKWebView ignores (P4-13) --------

const HOME_CSS = await Bun.file(
  new URL("../styles/home.css", import.meta.url).pathname,
).text();

// ---- RECENT KEEPS ITS FAVOURITES (owner, 2026-11-05) ----------------------
// The pane draws no Favourites block, and a starred chat is a Recent row like
// any other — its star filled beside the id (platform/ui/TaskStar, inside the
// borrowed row). Only the RAIL's own list leaves a favourite out, for its
// favourites section (shell/claude-rail).

/** The top-level blocks a mount drew, by class list, in document order. */
function blocks(r: ReturnType<typeof create>): string[] {
  const json = r.toJSON();
  const roots = (Array.isArray(json) ? json : [json]) as Json[];
  return roots.map((n) => String((n.props as { className?: string }).className ?? ""));
}

/** Each drawn row's key, whether it wears the last mark, and its press. */
function rowsOf(r: ReturnType<typeof create>) {
  return r.root.findAllByType(TaskRowItem).map((n) => ({
    key: (n.props as { task: Task }).task.key,
    selected: !!(n.props as { selected?: boolean }).selected,
    press: (n.props as { onPress?: () => void }).onPress,
  }));
}

test("NO FAVOURITES BLOCK: one lists block, Recent's heading alone", () => {
  const r = mount(
    <Lists file="/repo/x.py" recent={[chat("s1"), chat("fav1", { starred: true })]} artifacts={[]} onOpen={() => {}} />,
  );
  expect(blocks(r).length).toBe(1);
  const root = r.toJSON() as unknown as Json;
  expect(all(root, "c-head").map((n) => text(n))).toEqual(["Recent chats"]);
});

test("RECENT KEEPS STARRED CHATS: every row it was handed, in order", () => {
  const r = mount(
    <Lists
      file="/repo/x.py"
      recent={[
        chat("s1"),
        chat("fav1", { starred: true }),
        chat("s2"),
        chat("old", { starred: true, status: "archived" }),
      ]}
      artifacts={[]}
      onOpen={() => {}}
    />,
  );
  expect(rowsOf(r).map((x) => x.key)).toEqual(["s1", "fav1", "s2", "old"]);
});

// ---- THE PANEL HOME'S TWO SECTIONS (D1682) --------------------------------
// On the active tab's home a file's chats head the list, five of them before
// "See more", and the folder's others follow under the folder's name.

const { homeSplit } = await import("@shell/claude-rail/claude-rail-lib");
const SPLIT = homeSplit({ kind: "file", file: "/repo/x.py", dir: "/repo" })!;

test("TWO SECTIONS: the file's chats (five, then See more), then the folder's others", () => {
  const mine = ["a", "b", "c", "d", "e", "f", "g"].map((id) => chat(id));
  const folder = [chat("o1", { target: "/repo/y.py" }), chat("o2", { target: "/repo" })];
  const r = mount(<Lists file="/repo/x.py" recent={[...mine, ...folder]} split={SPLIT} artifacts={[]} onOpen={() => {}} />);
  const root = r.toJSON() as unknown as Json;
  expect(all(root, "c-head").map((n) => text(n))).toEqual(["Recent chats · x.py", "Recent chats · repo"]);
  expect(rowsOf(r).map((x) => x.key)).toEqual(["a", "b", "c", "d", "e", "o1", "o2"]);
  const more = all(root, "tasks-group-more");
  expect(more.map((n) => text(n))).toEqual(["See more"]);
  act(() => (more[0]!.props as { onClick: () => void }).onClick());
  expect(rowsOf(r).map((x) => x.key)).toEqual(["a", "b", "c", "d", "e", "f", "g", "o1", "o2"]);
  expect(all(r.toJSON() as unknown as Json, "tasks-group-more")).toEqual([]);
});

test("TWO SECTIONS: five or fewer file chats draw no See more; an empty section is not drawn", () => {
  const few = mount(<Lists file="/repo/x.py" recent={[chat("a"), chat("b")]} split={SPLIT} artifacts={[]} onOpen={() => {}} />);
  const fewRoot = few.toJSON() as unknown as Json;
  expect(all(fewRoot, "c-head").map((n) => text(n))).toEqual(["Recent chats · x.py"]);
  expect(all(fewRoot, "tasks-group-more")).toEqual([]);
  // No chat on the file: the folder's section alone.
  const none = mount(
    <Lists file="/repo/x.py" recent={[chat("o1", { target: "/repo/y.py" })]} split={SPLIT} artifacts={[]} onOpen={() => {}} />,
  );
  expect(all(none.toJSON() as unknown as Json, "c-head").map((n) => text(n))).toEqual(["Recent chats · repo"]);
  expect(rowsOf(none).map((x) => x.key)).toEqual(["o1"]);
});

test("PROJECT VIEW (D1819): a folder's own chats, then its projects as the Tasks page's folding groups", () => {
  const now = Date.now() / 1000;
  const at = (id: string, project: string, ago = 10) => chat(id, { project, target: project, last_active: now - ago });
  const own = ["a", "b", "c", "d", "e", "f"].map((id) => at(id, "/repo"));
  const app = ["p1", "p2", "p3", "p4", "p5", "p6"].map((id) => at(id, "/repo/apps/pin"));
  const recent = [...own, ...app, at("q", "/repo/lib", 30 * 86400)];
  const went: string[] = [];
  const list = (file: string, rows: Task[]) => (
    <Lists file={file} recent={rows} artifacts={[]} onOpen={() => {}} onNavigate={(url) => went.push(url)} />
  );
  const r = mount(list("/repo", recent));
  const json = () => r.toJSON() as unknown as Json;
  const heads = () => all(json(), "tasks-group-toggle");
  const press = (n: Json) => act(() => (n.props as { onClick: (e: unknown) => void }).onClick({ button: 0, preventDefault: () => {} }));
  const keys = () => rowsOf(r).map((x) => x.key);
  expect(all(json(), "c-head").map((n) => text(n))).toEqual(["Recent chats · repo"]);
  expect(heads().map((n) => text(n))).toEqual(["pin/apps(6)", "lib(1)"]);
  expect(heads().map((n) => n.props["aria-expanded"])).toEqual([true, false]);
  expect(heads()[0]!.props["data-hint"]).toBe("/repo/apps/pin");
  expect(keys()).toEqual(["a", "b", "c", "d", "e", "p1", "p2", "p3", "p4", "p5"]);

  // See more opens its own section, a heading folds its own; both hold
  // through a refresh.
  press(all(json(), "tasks-group-more")[1]!);
  press(heads()[1]!);
  act(() => r.update(list("/repo", [...recent])));
  expect(keys()).toEqual(["a", "b", "c", "d", "e", "p1", "p2", "p3", "p4", "p5", "p6", "q"]);
  press(heads()[0]!);
  expect(keys()).toEqual(["a", "b", "c", "d", "e", "q"]);

  // The door beside the heading opens the folder.
  const door = all(json(), "tasks-group-add")[0]!;
  press(door);
  expect(went).toEqual([String(door.props.href)]);

  // Another place starts afresh; with no project below, nothing is capped.
  act(() => r.update(list("/repo/apps/pin", app)));
  expect(all(json(), "c-head").map((n) => text(n))).toEqual(["Recent chats · pin"]);
  expect(keys()).toEqual(["p1", "p2", "p3", "p4", "p5", "p6"]);
  expect(all(json(), "tasks-group-more")).toEqual([]);
});

test("PROJECT VIEW: a folder whose chats are all archived lists them", () => {
  const r = mount(
    <Lists file="/repo" recent={[chat("z", { target: "/repo", status: "archived" })]} artifacts={[]} onOpen={() => {}} />,
  );
  expect(all(r.toJSON() as unknown as Json, "c-head").map((n) => text(n))).toEqual(["Recent chats · repo"]);
  expect(rowsOf(r).map((x) => x.key)).toEqual(["z"]);
});

test("only starred rows on the pane: Recent lists them, no Favourites heading", () => {
  const r = mount(<Lists file="/repo/x.py" recent={[chat("fav1", { starred: true })]} artifacts={[]} onOpen={() => {}} />);
  expect(rowsOf(r).map((x) => x.key)).toEqual(["fav1"]);
  expect(JSON.stringify(r.toJSON())).not.toContain("Favourites");
});

test("A/B ROW: a Recent row wears the star in its count slot — filled when starred", async () => {
  {
    const r = mount(
      <Lists file="/repo/x.py" recent={[chat("s1"), chat("fav1", { starred: true })]} artifacts={[]} onOpen={() => {}} />,
    );
    const stars = r.root.findAll((n) => n.type === "button" && n.props["data-task-star"] !== undefined);
    // THE COUNT SLOT'S OTHER OCCUPANT (the a/b row, Akshil 2026-11-15): each
    // star sits in its own seat, immediately after the row's message count —
    // and no longer left of the id.
    const cls = (n: (typeof stars)[number]) => String(n.props.className ?? "");
    for (const s of stars) {
      // Up past the star's own components to the host element that seats it.
      let seat = s.parent!;
      while (typeof seat.type !== "string" && seat.parent) seat = seat.parent;
      expect(cls(seat)).toContain("tasks-bseat--fav");
      const kids = seat.parent!.children.filter((c) => typeof c !== "string") as typeof stars;
      const at = kids.indexOf(seat);
      expect(cls(kids[at - 1]!)).toContain("tasks-row-msgs");
      const idAt = kids.findIndex((c) => cls(c).includes("tasks-idslot"));
      expect(idAt).toBeGreaterThan(-1);
      expect(idAt).toBeLessThan(at);
    }
    expect(stars.map((n) => [n.props["data-task-star"], n.props["aria-pressed"]])).toEqual([
      ["s1", false],
      ["fav1", true],
    ]);
  }
});

test("A/B ROW: every numbered row's status icon is the icon picker's button, ring or face", async () => {
  // Akshil, 2026-11-15: "click on status icon, when it is fav … change icon";
  // 2026-11-16: the icon is not the star's — the plain ring of any task opens
  // the picker too. A row with no number yet has nothing to stamp a pick on.
  const r = mount(
    <Lists
      file="/repo/x.py"
      recent={[chat("s1"), chat("fav1", { starred: true, icon_slot: 3 }), chat("s3", { task_id: "" })]}
      artifacts={[]}
      onOpen={() => {}}
    />,
  );
  const rows = all(r.toJSON() as Json, "tasks-row");
  expect(rows.length).toBe(3);
  const picks = rows.map((row) => all(all(row, "tasks-rowmark")[0], "task-icon-pick"));
  expect(picks[0].length).toBe(1);
  expect(picks[1].length).toBe(1);
  expect(picks[2].length).toBe(0);
  for (const pick of picks.slice(0, 2)) {
    expect((pick[0].props as { "aria-label"?: string })["aria-label"]).toBe("Choose icon");
  }
  // The ring is drawn inside the button on s1, the glyph on fav1.
  expect(JSON.stringify(picks[0][0])).not.toContain("schedule-ring--glyph");
  expect(JSON.stringify(picks[1][0])).toContain("schedule-ring--glyph");
  // The ring's slot holds no filing button on either: Archive is the id's.
  for (const row of rows) expect(all(all(row, "tasks-rowmark")[0], "tasks-act").length).toBe(0);
});

test("a Recent press moves the list's last mark, never the rail favourites' own", async () => {
  const { lastChatId, lastFav, setLastChat, setLastFav } = await import("@platform/lib/last-chat");
  act(() => {
    setLastChat("none");
    setLastFav("keep");
  });
  const r = mount(
    <Lists file="/repo/x.py" recent={[chat("s1"), chat("s2")]} artifacts={[]} onOpen={() => {}} onNavigate={() => {}} />,
  );
  act(() => rowsOf(r).find((x) => x.key === "s2")!.press!());
  expect(rowsOf(r).filter((x) => x.selected).map((x) => x.key)).toEqual(["s2"]);
  expect(lastFav()).toBe("keep");
  expect(lastChatId(chat("s2"))).toBeTruthy();
});

test("NO flex-basis anywhere in home.css — WKWebView ignores it outright", () => {
  // T:2755-2769 records why, and `composer.css:302-307` spells the same intent
  // as `width: 100%` for the same reason. A DMG-only defect no browser check
  // can catch, so it is pinned as a rule assertion instead (P4-13 / B-33).
  // Comments stripped first: the rule's own note NAMES the property it refuses,
  // and a grep that cannot tell a declaration from an explanation would make
  // documenting the ban impossible.
  const decls = HOME_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
  expect(decls).not.toContain("flex-basis");
});

test("THE ROWS RENDER THE PROTOCOL'S TITLE, not a second copy of it (P4-04)", () => {
  // `ui/list-rows.ts` used to spell its own: `MARKER_JOIN = " · "` where both
  // T:10538 and `wire.ts:58` say `" + "`, invented marker words ("picture",
  // "comments") instead of the wire's, and an opener table with only the PROSE
  // openers — so a truncated preview leaked its literal tag as the row title.
  // That copy was what the live rows AND the snapshot run headings used, while
  // `protocol/history.ts`'s (which had all three right) was imported by nothing
  // but its own test (P4-04 / B-30).
  expect(rowsSessionTitle).toBe(protoSessionTitle);
  // And the row a truncated pane-shot names is its marker's WORDS, never a tag.
  expect(rowsSessionTitle({ id: "s1", preview: "<pane-shot>\nThe user att" })).toBe(
    "pane screenshot",
  );
});

// ---- DRAFT ROWS ARE NOT INERT ROWS (Akshil, 2026-09-14) ---------------------
//
// Every `kind: "draft"` row used to fall out of `pressFor`'s first line — no
// `session_id`, therefore no press — which drew a lit, titled, Draft-chipped row
// that did nothing at all. A draft HAS somewhere to go; it is simply not a
// conversation, and where it goes is what `draft_kind` is for.

/** A never-sent chat, as `/api/tasks` emits it (`_new_chat_draft_row`): no
 *  session, a `file` that is the `new:<file>` key's own half, and the unsent
 *  line as its `draft`. */
function chatDraft(over: Partial<Task> = {}): Task {
  return {
    key: "new:/repo/x.py",
    task_id: "TASK-900",
    kind: "draft",
    state: "draft",
    draft_kind: "chat",
    draft_id: "",
    project: "/repo",
    target: "/repo/x.py",
    file: "/repo/x.py",
    session_id: "",
    title: "ship the thing",
    title_source: "draft",
    description: "",
    status: "draft",
    unread: 0,
    message_count: 0,
    draft: { preview: "ship the thing", updated_at: Date.now() / 1000, kind: "chat" },
    last_active: Date.now() / 1000,
    ...over,
  } as unknown as Task;
}

/** A draft row's press, as `Lists` reports it: the ROW, and nothing else. */
function pressDraft(recent: Task[], over: Record<string, unknown> = {}) {
  const pressed: Task[] = [];
  const hops: string[] = [];
  const r = mount(
    <Lists
      {...TABBED}
      recent={recent}
      onOpen={() => {}}
      onFillDraft={(t) => pressed.push(t)}
      onNavigate={(u) => hops.push(u)}
      {...over}
    />,
  );
  return { r, pressed, hops };
}

test("A DRAFT ROW HANDS THE ROW TO THE HOST, and draws no link of its own", () => {
  // The list's whole job is handing the ROW over untouched — no read, no write,
  // and no URL of its own. Where it goes is the host's one answer
  // (`ClaudeChat.onFillDraft` → `list-rows.draftHref`), so the press cannot mean
  // one thing on the landing and another on the Tasks page. No href either: a
  // draft press is a callback, so there is nothing for a ⌘-click to open in a
  // tab that would arrive without it.
  const { r, pressed, hops } = pressDraft([chatDraft()]);
  const row = taskRow(r);
  expect(String((row.props as { className?: string }).className)).not.toContain(
    "is-inert",
  );
  act(() => (row.props as { onClick(): void }).onClick());
  expect(pressed.map((t) => t.key)).toEqual(["new:/repo/x.py"]);
  expect(hops).toEqual([]);
  expect(r.root.findAll((n) => n.type === "a").length).toBe(0);
});

test("…and a chat draft about ANOTHER file is the same press", () => {
  // Which folder the words were typed in decides what the CARD opens on, not
  // whether the row is a door: the list hands over the row either way.
  const other = chatDraft({
    key: "new:/repo/other.py",
    target: "/repo/other.py",
    file: "/repo/other.py",
  });
  const { r, pressed, hops } = pressDraft([other]);
  act(() => (taskRow(r).props as { onClick(): void }).onClick());
  expect(pressed.map((t) => t.file)).toEqual(["/repo/other.py"]);
  expect(hops).toEqual([]);
  expect(r.root.findAll((n) => n.type === "a").length).toBe(0);
});

test("A TASK DRAFT is the same press — one gesture, both kinds", () => {
  const form = chatDraft({
    key: "draft:d-7",
    draft_kind: "task",
    draft_id: "d-7",
    file: "/repo",
    target: "/repo",
    draft: null,
  } as Partial<Task>);
  const { r, pressed, hops } = pressDraft([form]);
  act(() => (taskRow(r).props as { onClick(): void }).onClick());
  expect(pressed.map((t) => t.draft_id)).toEqual(["d-7"]);
  expect(hops).toEqual([]);
  expect(r.root.findAll((n) => n.type === "a").length).toBe(0);
});

test("a LOCKED block still refuses every draft row", () => {
  // P4-23 is about the block, not about which kind of row is in it.
  const { r, pressed } = pressDraft([chatDraft()], { disabled: true });
  act(() => (taskRow(r).props as { onClick?(): void }).onClick?.());
  expect(pressed).toEqual([]);
  expect(r.root.findAll((n) => n.type === "a").length).toBe(0);
});

// ---- a press OPENS the record where it is; it never moves it ---------------
//
// design "one record", §1. The press used to be a MOVE: it read the source
// record whole, wrote the words into whichever composer the reader happened to
// be looking at, and deleted the source. That needed five mechanisms —
// read-whole-or-refuse, a guard against a second press landing mid-move, an
// ordering against the destination's own autosave, a join rule both sides had
// to predict, and an undo for every step that could fail. All five are gone,
// because the one thing the move existed to prevent (one sentence, two rows,
// two TASK numbers) cannot happen if nothing is ever copied.

test("a chat draft's press is the row, handed over whole", () => {
  const { r, pressed } = pressDraft([chatDraft({ key: "new:/repo/other.py" })]);
  expect(pressed.map((t) => t.key)).toEqual([]);
  act(() => (taskRow(r).props as { onClick(): void }).onClick());
  expect(pressed.map((t) => t.key)).toEqual(["new:/repo/other.py"]);
  // The host decides where that goes (`ClaudeChat.onFillDraft` → `draftHref`);
  // what the LIST owes is handing the row over untouched, with no read and no
  // write of its own on the way.
});

test("A SCHEDULED-LATER ROW OPENS ITS CARD, and it is a real link", () => {
  // Akshil, 2026-09-16: every Upcoming row opens a card. A message waiting to go
  // out has no thread to show and is not a draft, so the card that can change or
  // stop it is the only thing its press could mean — and unlike a draft's, this
  // press IS a URL, so it stretches a real href a ⌘-click can take.
  const waiting = chatDraft({
    key: "pending:e-4",
    kind: "task",
    state: "upcoming",
    status: "upcoming",
    draft_kind: "",
    draft_id: "",
    draft: null,
    session_id: "",
    messages: [{ entry_id: "e-4", state: "pending", at: 1, message_id: "m-4" }],
  } as unknown as Partial<Task>);
  const { r, hops } = pressDraft([waiting]);
  // A real href, so the press rides the stretched link the row already draws —
  // which is also what makes ⌘-click open the card in a tab.
  const link = r.root.findAll((n) => n.type === "a")[0];
  expect(link.props.href).toBe("/tasks?edit=e-4");
  act(() => (link.props as { onClick(ev: unknown): void })
    .onClick({ preventDefault() {}, metaKey: false, ctrlKey: false, button: 0 }));
  expect(hops).toEqual(["/tasks?edit=e-4"]);
});

test("…AND A SCHEDULED FOLLOW-UP ON AN EXISTING THREAD OPENS THE SAME CARD", () => {
  // Bugbot, PR #1180: Edit was wired only for upcoming rows with NO session, so
  // a message scheduled into a conversation that already exists fell through to
  // the transcript — and Recent chats became the one list where an Upcoming
  // press means something different. `upcomingEditEntry` has never asked about
  // a session (the Tasks List and Board both open the card for this row), so
  // neither does this.
  const later = chatDraft({
    key: "sess-7",
    kind: "task",
    state: "upcoming",
    status: "upcoming",
    draft_kind: "",
    draft_id: "",
    draft: null,
    session_id: "sess-7",
    messages: [{ entry_id: "e-8", state: "pending", at: 1, message_id: "m-8" }],
  } as unknown as Partial<Task>);
  const { r, hops } = pressDraft([later]);
  const link = r.root.findAll((n) => n.type === "a")[0];
  expect(link.props.href).toBe("/tasks?edit=e-8");
  act(() => (link.props as { onClick(ev: unknown): void })
    .onClick({ preventDefault() {}, metaKey: false, ctrlKey: false, button: 0 }));
  // The card, not the thread: `onOpen` is what a transcript press would call.
  expect(hops).toEqual(["/tasks?edit=e-8"]);
});

test("…BUT A QUEUED CHAT OPENS ITS CHAT, NOT A CARD", () => {
  // The merge of the project queue (PR #1124) into one-record (PR #1180),
  // 2026-09-17. A message a reader typed into a composer and that is waiting
  // behind somebody else's run in the same folder lands in the `queued` lane
  // with exactly one message pending — so `upcomingEditEntry` answers for it
  // and would send the press to the Edit card, taking the conversation away
  // from the one row whose entire content IS a conversation. `taskHref` is the
  // narrower question (queued, chat-origin, names a folder) and is therefore
  // asked first, which is the order the Tasks page reads these two in as well.
  const queued = chatDraft({
    key: "pending:e-9",
    kind: "task",
    state: "queued",
    status: "queued",
    entry_origin: "chat",
    draft_kind: "",
    draft_id: "",
    draft: null,
    session_id: "",
    messages: [{ entry_id: "e-9", state: "pending", at: 1, message_id: "m-9" }],
  } as unknown as Partial<Task>);
  const { r, hops } = pressDraft([queued]);
  const link = r.root.findAll((n) => n.type === "a")[0];
  expect(link.props.href).toBe(
    "/explorer/view/repo/x.py?_side=claude&session_id=&queued=e-9",
  );
  act(() => (link.props as { onClick(ev: unknown): void })
    .onClick({ preventDefault() {}, metaKey: false, ctrlKey: false, button: 0 }));
  expect(hops).toEqual(["/explorer/view/repo/x.py?_side=claude&session_id=&queued=e-9"]);
});

test("…and a queued FORM still opens its card, because it has one", () => {
  // The other half of the same rule: an entry the New task modal or the
  // calendar composed is also keyed `pending:<entry>` and can also be `queued`,
  // and its content is an instruction that has not run. `taskHref` refuses it
  // (`entry_origin`), so it falls through to the card — the same answer the
  // Tasks List and Board give it.
  const form = chatDraft({
    key: "pending:e-10",
    kind: "task",
    state: "queued",
    status: "queued",
    entry_origin: "form",
    draft_kind: "",
    draft_id: "",
    draft: null,
    session_id: "",
    messages: [{ entry_id: "e-10", state: "pending", at: 1, message_id: "m-10" }],
  } as unknown as Partial<Task>);
  const { r, hops } = pressDraft([form]);
  const link = r.root.findAll((n) => n.type === "a")[0];
  expect(link.props.href).toBe("/tasks?edit=e-10");
  act(() => (link.props as { onClick(ev: unknown): void })
    .onClick({ preventDefault() {}, metaKey: false, ctrlKey: false, button: 0 }));
  expect(hops).toEqual(["/tasks?edit=e-10"]);
});

test("A DRAFT ROW CARRIES THE DISCARD, and no other row does", () => {
  // design.md, PR C: the one action a draft row has. Same class as the List's
  // missing-folder trash, so it is the same button under the same hover rule.
  const { r } = pressDraft([chatDraft()]);
  const trash = r.root.findAll(
    (n) => typeof n.type === "string"
      && String((n.props as { className?: string }).className ?? "")
        .split(/\s+/).includes("tasks-act--delete"),
  );
  expect(trash.length).toBe(1);
  expect((trash[0].props as { title?: string }).title).toBe("Discard draft");

  const plain = mount(
    <Lists {...TABBED} recent={[chat("s1")]} onOpen={() => {}} onFillDraft={() => {}} />,
  );
  expect(plain.root.findAll(
    (n) => typeof n.type === "string"
      && String((n.props as { className?: string }).className ?? "")
        .split(/\s+/).includes("tasks-act--delete"),
  ).length).toBe(0);
});

test("pressing it deletes the draft, and never presses the row", async () => {
  // ONE REQUEST. The composer holding these words is no longer told anything
  // before the DELETE: the delete states the version it read, so a write still
  // on the wire from that box is refused rather than landing after it and
  // putting the draft back (design "one record", §2).
  const calls: Array<{ method: string; url: string }> = [];
  const realFetch = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: { method?: string }) => {
    calls.push({ method: init?.method ?? "GET", url: String(input) });
    return { ok: true, status: 200, json: async () => ({ ok: true }) } as unknown as Response;
  };
  try {
    const { r, pressed } = pressDraft([chatDraft()]);
    const trash = r.root.find(
      (n) => typeof n.type === "string"
        && String((n.props as { className?: string }).className ?? "")
          .split(/\s+/).includes("tasks-act--delete"),
    );
    let stopped = false;
    await act(async () => {
      (trash.props as { onClick(e: unknown): void }).onClick({
        stopPropagation: () => {
          stopped = true;
        },
      });
      // A macrotask, not a microtask drain: the handler's own `finally` lands
      // after the stubbed fetch resolves, and it sets state — so it has to be
      // inside this `act` or React says so.
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(stopped).toBe(true);
    expect(pressed).toEqual([]);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "DELETE /api/drafts/chat/new%3A/repo/x.py",
    ]);
  } finally {
    (globalThis as { fetch: unknown }).fetch = realFetch;
  }
});

test("a host that offers no fill leaves the row inert rather than lit and dead", () => {
  const r = mount(<Lists {...TABBED} recent={[chatDraft()]} onOpen={() => {}} />);
  expect((taskRow(r).props as { onClick?(): void }).onClick).toBeUndefined();
  expect(r.root.findAll((n) => n.type === "a").length).toBe(0);
});

test("EVERY press seeds the header's identity — the hop as much as the in-place open", () => {
  // Akshil QA, 2026-09-14: on a FOLDER pane every chat is about some file inside
  // it, so `taskPane` answers with a path for every row and the hop is the only
  // arm that ever runs. Seeding only the in-place arm meant the header on the
  // page that opens still waited out the whole 800-row listing — which is the
  // bug the seed was written for.
  resetSessionSeeds();
  const hops: string[] = [];
  const here = chat("s1");
  const there = chat("s2", { key: "s2", session_id: "s2", target: "/repo/other.py" });
  const r = mount(
    <Lists
      {...TABBED}
      recent={[here, there]}
      onOpen={() => {}}
      onNavigate={(u) => hops.push(u)}
    />,
  );
  // Both rows navigate now, so both seed on the way out (not only the hop).
  const links = r.root.findAll((n) => n.type === "a");
  for (const id of ["s1", "s2"]) {
    const link = links.find((l) => String((l.props as { href: string }).href).includes(`session_id=${id}`))!;
    act(() =>
      (link.props as { onClick(e: unknown): void }).onClick({ preventDefault() {}, button: 0 }),
    );
    expect(sessionSeed(id)?.key).toBe(id);
  }
  expect(hops.length).toBe(2);
  resetSessionSeeds();
  // …and the in-place fallback (no navigator) seeds too.
  const bare = mount(<Lists {...TABBED} recent={[here]} onOpen={() => {}} />);
  const rows = bare.root.findAll(
    (n) =>
      typeof n.type === "string" &&
      /(^| )tasks-row( |$)/.test(String((n.props as { className?: string }).className || "")),
  );
  act(() => (rows[0].props as { onClick(): void }).onClick());
  expect(sessionSeed("s1")?.key).toBe("s1");
  resetSessionSeeds();
});

// ---- EVERY HOST SHOWS UPCOMING, THE EXPLORER PANEL INCLUDED (design
// "drafts: one record", §6 — #1168 reverted) --------------------------------
//
// A draft is a task row with a TASK number on it, and a reader who opens the
// chat beside the file on screen to talk about it is the
// reader most likely to have left half a sentence in that very folder's
// composer. Hiding the lane there hid the one row they could act on and made
// the panel disagree with List, Board and Cards about what exists. So there is
// no per-host filter left at all: `Lists` draws what it is given, and no host
// passes an opinion about lanes.

test("every host draws the Upcoming lane; no host can filter it out", () => {
  const rows = [
    chat("done1", { status: "done" }),
    chat("later1", { key: "later1", session_id: "later1", status: "upcoming" }),
    chatDraft(),
  ];
  const shown = mount(
    <Lists file="/repo/x.py" recent={rows} artifacts={[]} onOpen={() => {}} />,
  );
  expect(taskRows(shown).length).toBe(3);
});

test("A/B ROW: a Recent chats row's Archive stands over the id, not the ring", async () => {
  {
    // The a/b row (Akshil, 2026-11-15): the same button, in the id's slot.
    const r = mount(
      <Lists
        file="/repo/x.py"
        recent={[
          chat("s1", { status: "done" }),
          chat("s2", { status: "archived" }),
          chat("s3", { status: "in_progress" }),
        ]}
        artifacts={[]}
        onOpen={() => {}}
      />,
    );
    const json = r.toJSON() as Json;
    const rows = all(json, "tasks-row");
    expect(rows.length).toBe(3);
    const kinds = rows.map((row) => {
      const act = all(row, "tasks-act")[0];
      return act ? String((act.props as { className?: string }).className) : "";
    });
    expect(kinds[0]).toContain("tasks-act--archive");
    expect(kinds[1]).toContain("tasks-act--unarchive");
    // A run in flight is the one row with nothing to file.
    expect(kinds[2]).toBe("");
    // Inside the id's slot (the ring's until 2026-11-15), so no pixel of the row
    // moves when it appears — and the ring's own slot holds no button any more.
    expect(all(all(rows[0], "tasks-idslot")[0], "tasks-act").length).toBe(1);
    expect(all(all(rows[0], "tasks-rowmark")[0], "tasks-act").length).toBe(0);
    for (const row of rows) {
      expect(String((row.props as { className?: string }).className)).toContain("tasks-row--ab");
    }
  }
});

test("THE FOLD: Recent past one seed draws its tail as placeholders, last pick pinned", async () => {
  // The home's Recent list borrows the Tasks List's fold (platform/lib/row-fold.ts).
  // No IntersectionObserver reports here, so the band is the seed's range —
  // which is exactly the first paint a browser shows before its first report.
  const { REVEAL_SEED } = await import("@platform/lib/row-fold");
  const { lastChatId, setLastChat } = await import("@platform/lib/last-chat");
  const many = (n: number) => Array.from({ length: n }, (_, i) => chat(`s${i}`));
  act(() => setLastChat("none"));
  try {
    // ONE SEED OR LESS: every row drawn in full, as before the fold.
    const short = mount(
      <Lists file="/repo/x.py" recent={many(REVEAL_SEED)} artifacts={[]} onOpen={() => {}} />,
    );
    expect(all(short.toJSON() as Json, "is-folded").length).toBe(0);
    expect(all(short.toJSON() as Json, "tasks-row").length).toBe(REVEAL_SEED);

    // PAST IT: every row still a `.tasks-node` in order, the tail placeholders
    // holding their titles (find-in-page), and the last-picked row drawn in
    // full wherever it sits.
    const rows = many(REVEAL_SEED + 5);
    act(() => setLastChat(lastChatId(rows[REVEAL_SEED + 2]!)));
    const long = mount(
      <Lists file="/repo/x.py" recent={rows} artifacts={[]} onOpen={() => {}} />,
    );
    const json = long.toJSON() as Json;
    expect(all(json, "tasks-node").length).toBe(REVEAL_SEED + 5);
    const folded = all(json, "is-folded");
    expect(folded.length).toBe(4);
    for (const node of folded) expect(text(node)).toBe("hello");
    expect(all(json, "tasks-row").length).toBe(REVEAL_SEED + 1);
    expect(all(json, "is-selected").length).toBe(1);
    // And the press of a drawn row still reaches the host through the fold's
    // stable handle.
    const opened: string[] = [];
    const pressed = mount(
      <Lists file="/repo/x.py" recent={rows} artifacts={[]} onOpen={(id) => opened.push(id)} />,
    );
    act(() => (taskRows(pressed)[3]!.props as { onClick(): void }).onClick());
    expect(opened).toEqual(["s3"]);
  } finally {
    act(() => setLastChat("none"));
  }
});
