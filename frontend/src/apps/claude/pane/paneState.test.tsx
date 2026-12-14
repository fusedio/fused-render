// `usePaneState` ACROSS A TARGET CHANGE — the one thing the promise in `ready`
// does not cover.
//
// `ready` was always per-target, so every caller that AWAITS it has always been
// correct. `status`, `decision` and `noPane` are read SYNCHRONOUSLY, and they
// used to be left on the PREVIOUS file for the length of the new file's stat:
// the pane went on framing the old document, and `has_pane` answered `true` off
// a stale `status: "ready"` — which walks straight past the `"resolving" → null`
// guard in ClaudeChat that exists to stop a session being spawned without
// `mcp__fused_render__app_state` (Bugbot, PR #1061). The guard only ever
// protected the FIRST target, because only that one's state STARTS OUT
// resolving.
//
// Deliberately NOT `mock.module("@platform/lib/api", …)` — see the header of
// apps/explorer/FilesHome.render.test.tsx for why that broke CI process-wide.
// `statPath` is a thin `getJson` wrapper, so this stubs `globalThis.fetch`, the
// plain unfrozen global, and drives the round trip by hand.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterEach, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { createElement } from "react";
import type { StatResult } from "@platform/lib/api";

const { usePaneState, AppPane } = await import("./AppPane");
const { createMemoryParamsStore } = await import("../params/store");
const { primePaneNoun, forgetNoun, knownNoun, resetKnownNounsForTests } = await import("./known-nouns");

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  resetKnownNounsForTests();
});

const statFor = (path: string): StatResult => ({
  path,
  name: path.slice(path.lastIndexOf("/") + 1),
  is_dir: false,
  size: 10,
  mtime: 1,
  // One offerable entry, so `decidePane` answers a real `src` and the status
  // lands on "ready" rather than "none".
  templates: [{ mode: "code", path: "/t/code/template.html", icon: "/t/code/icon.svg" }],
});

/** Every /api/fs/stat call, held open until the test releases it — the window
 *  this whole file is about is precisely "the new stat has not landed yet". */
function heldFetch() {
  const pending: Array<{ path: string; send: () => void }> = [];
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = String(input);
    const path = decodeURIComponent(url.slice(url.indexOf("path=") + 5));
    return new Promise((resolve) => {
      pending.push({
        path,
        send: () =>
          resolve(
            new Response(JSON.stringify(statFor(path)), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
          ),
      });
    });
  }) as typeof fetch;
  return pending;
}

/** The project's TS lib target predates `Array.prototype.at`. */
const last = <T,>(a: T[]): T => a[a.length - 1];

interface Seen {
  status: string;
  src: string | null;
  noPane: boolean;
}

/** Renders the hook and records what a synchronous reader would have seen on
 *  every render — which is how `has_pane` and the pane's `src` read it. */
function mount(file: string | null) {
  const seen: Seen[] = [];
  function Probe({ file }: { file: string | null }) {
    const pane = usePaneState({ file, chatOnly: false });
    seen.push({ status: pane.status, src: pane.decision?.src ?? null, noPane: pane.noPane });
    return null;
  }
  let r!: ReactTestRenderer;
  act(() => {
    r = create(createElement(Probe, { file }));
  });
  return { seen, rerender: (next: string | null) => act(() => r.update(createElement(Probe, { file: next }))) };
}

test("a file hop resets the state in the same render, so nothing reads the old target", async () => {
  const pending = heldFetch();
  const { seen, rerender } = mount("/w/one.html");

  expect(last(seen)).toEqual({ status: "resolving", src: null, noPane: false });

  // The first target settles.
  await act(async () => {
    pending.find((p) => p.path === "/w/one.html")!.send();
    await Promise.resolve();
  });
  expect(last(seen).status).toBe("ready");
  expect(last(seen).src).toContain("one.html");

  // THE HOP. The second stat is still out, and this is the render every
  // synchronous reader gets — it must already describe the NEW target and not
  // the old one. Before the fix this read `{status: "ready", src: …one.html…}`,
  // which is `has_pane: true` for a pane that is framing someone else's file.
  rerender("/w/two.html");
  expect(last(seen)).toEqual({ status: "resolving", src: null, noPane: false });

  // And no stale frame was ever painted in between: no render after the hop
  // carried the first target's src.
  const afterHop = seen.slice(seen.findIndex((s) => s.src === null && s.status === "resolving" && seen.indexOf(s) > 1));
  expect(afterHop.some((s) => s.src?.includes("one.html"))).toBe(false);

  await act(async () => {
    pending.find((p) => p.path === "/w/two.html")!.send();
    await Promise.resolve();
  });
  expect(last(seen).status).toBe("ready");
  expect(last(seen).src).toContain("two.html");
});

test("a hop to a null target reads as no-pane at once, not as the old file's pane", async () => {
  const pending = heldFetch();
  const { seen, rerender } = mount("/w/one.html");
  await act(async () => {
    pending.find((p) => p.path === "/w/one.html")!.send();
    await Promise.resolve();
  });
  expect(last(seen).status).toBe("ready");

  // `null` has no target to stat, so there is nothing to wait for and the
  // answer is immediate — the initial-state rule (`noPaneTarget`) applied to a
  // hop rather than only to a first mount.
  rerender(null);
  expect(last(seen)).toEqual({ status: "none", src: null, noPane: true });
});

test("the no-pane latch re-arms with the target, so the next paneless hop still enters", async () => {
  const pending = heldFetch();
  const flag = { current: false };
  const seen: boolean[] = [];
  function Probe({ file }: { file: string | null }) {
    const pane = usePaneState({ file, chatOnly: false, noPaneFlag: flag });
    seen.push(pane.noPane);
    return null;
  }
  let r!: ReactTestRenderer;
  act(() => {
    r = create(createElement(Probe, { file: null }));
  });
  // A null target latches no-pane.
  expect(flag.current).toBe(true);

  // A hop to a real file must clear the latch — left set, the target below
  // would never run the five steps, and worse, a later paneless target would
  // silently skip them too.
  act(() => r.update(createElement(Probe, { file: "/w/one.html" })));
  expect(flag.current).toBe(false);
  await act(async () => {
    pending.find((p) => p.path === "/w/one.html")!.send();
    await Promise.resolve();
  });
  expect(last(seen)).toBe(false);
});

// ---- a chat-only mount starts on its target's noun ------------------------
//
// The workspace panel's home is a NEW chat mount each time it follows the tab
// (panel-chats: a home is never kept). Its head's place tags and its
// placeholder come from the noun, and a mount that waits for its own stat
// painted a head of a lone ⋮ first, then the tags (owner, 2026-12-14:
// "header of sidebar … flashes"). These read the noun a synchronous reader
// sees at the FIRST render, while the mount's own stat is still held open.

/** The nouns every render of a chat-only mount on `file` saw. */
function mountChatOnly(file: string) {
  const nouns: string[] = [];
  function Probe() {
    nouns.push(usePaneState({ file, chatOnly: true }).noun);
    return null;
  }
  let r!: ReactTestRenderer;
  act(() => {
    r = create(createElement(Probe));
  });
  return { nouns, unmount: () => act(() => r.unmount()) };
}

test("a chat-only target statted before starts its next mount on that noun", async () => {
  const pending = heldFetch();
  const first = mountChatOnly("/w/notes.md");
  expect(first.nouns).toEqual([""]);
  await act(async () => {
    pending.find((p) => p.path === "/w/notes.md")!.send();
    await Promise.resolve();
  });
  expect(last(first.nouns)).toBe("file");
  first.unmount();

  // The home following the tab back: a new mount, its stat out again.
  const again = mountChatOnly("/w/notes.md");
  expect(again.nouns[0]).toBe("file");
  expect(again.nouns).not.toContain("");
});

test("a primed target starts even its first mount on its noun", async () => {
  const pending = heldFetch();
  const primed = primePaneNoun("/w/script.py");
  // One ask per target, however often it is primed.
  void primePaneNoun("/w/script.py");
  expect(pending.filter((p) => p.path === "/w/script.py")).toHaveLength(1);
  await act(async () => {
    pending.find((p) => p.path === "/w/script.py")!.send();
    await primed;
  });
  const m = mountChatOnly("/w/script.py");
  expect(m.nouns[0]).toBe("file");
});

test("a remembered target whose stat now fails loses its noun, and its next mount starts blank", async () => {
  const pending = heldFetch();
  const first = mountChatOnly("/w/gone.md");
  await act(async () => {
    pending.find((p) => p.path === "/w/gone.md")!.send();
    await Promise.resolve();
  });
  expect(last(first.nouns)).toBe("file");
  first.unmount();

  // The file is deleted: the next mount starts on the remembered noun, its
  // stat fails, and the noun goes with it.
  globalThis.fetch = (() => Promise.resolve(new Response("gone", { status: 404 }))) as unknown as typeof fetch;
  const again = mountChatOnly("/w/gone.md");
  expect(again.nouns[0]).toBe("file");
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(last(again.nouns)).toBe("");
  again.unmount();
  expect(mountChatOnly("/w/gone.md").nouns[0]).toBe("");
});

test("a prime that began before its target was forgotten does not remember its late answer", async () => {
  const pending = heldFetch();
  const primed = primePaneNoun("/w/late.md");
  // The mount's own stat failed meanwhile: the target is forgotten.
  forgetNoun("/w/late.md");
  await act(async () => {
    pending.find((p) => p.path === "/w/late.md")!.send();
    await primed;
  });
  expect(knownNoun("/w/late.md")).toBeUndefined();
});

test("a target never statted still starts blank, and a pane target always does", async () => {
  const pending = heldFetch();
  expect(mountChatOnly("/w/new.md").nouns[0]).toBe("");
  // A target with a pane of its own starts "resolving" as before, even one
  // whose noun is known: the noun comes with its decision, never ahead of it.
  const primed = primePaneNoun("/w/x.html");
  await act(async () => {
    pending.find((p) => p.path === "/w/x.html")!.send();
    await primed;
  });
  const seen: string[] = [];
  function Probe() {
    seen.push(usePaneState({ file: "/w/x.html", chatOnly: false }).noun);
    return null;
  }
  act(() => {
    create(createElement(Probe));
  });
  expect(seen[0]).toBe("");
});

// ---- the left bar's two-pass re-measure (T:5661-5667) ---------------------

test("the bar coming or going re-measures NOW and again on the next frame", async () => {
  // T:5661-5667 states both reasons at this exact transition: "the bar is a row
  // ABOVE #leftview, so showing or hiding it changes that box — and the pins
  // are positioned in #leftview coordinates. Re-measure twice […]: reading a
  // rect flushes THIS document's layout now, and the framed document only
  // reflows to the iframe's new height on the next frame."
  //
  // One pass alone left the pins the bar's 43px off — for a frame if the framed
  // document reflowed promptly, and until some unrelated repaint if it did not.
  const frames: Array<() => void> = [];
  const realRaf = globalThis.requestAnimationFrame;
  const realCancel = globalThis.cancelAnimationFrame;
  let cancelled = 0;
  (globalThis as { requestAnimationFrame: unknown }).requestAnimationFrame = (
    cb: () => void,
  ): number => {
    frames.push(cb);
    return frames.length;
  };
  (globalThis as { cancelAnimationFrame: unknown }).cancelAnimationFrame = (): void => {
    cancelled += 1;
  };

  try {
    const measures: number[] = [];
    const params = createMemoryParamsStore();
    // TWO modes, so `leftBarShown` answers `true` — a one-item picker is chrome
    // the pane deliberately does not draw.
    const decision = {
      src: "/render?path=%2Fw%2Fa.md",
      leftModes: [
        { mode: "code", path: "/t/code/template.html", icon: null },
        { mode: "markdown", path: "/t/markdown/template.html", icon: null },
      ],
      paneNoun: "preview" as const,
    };
    const pane = {
      status: "ready" as const,
      decision,
      noPane: false,
      error: null,
      ready: Promise.resolve(),
    };

    let r!: ReactTestRenderer;
    await act(async () => {
      r = create(
        createElement(AppPane, {
          pane: pane as never,
          params: params as never,
          file: "/w/a.md",
          narrowView: null,
          onRemeasure: () => measures.push(1),
        }),
      );
    });

    // The mount's own pass: one synchronous measure, one frame queued.
    expect(measures).toHaveLength(1);
    expect(frames).toHaveLength(1);
    await act(async () => frames.pop()!());
    expect(measures).toHaveLength(2);

    // …and the queued frame is CANCELLED on cleanup, so a fast toggle cannot
    // land a stale second measure after the bar has moved again.
    await act(async () => r.unmount());
    expect(cancelled).toBeGreaterThan(0);
  } finally {
    globalThis.requestAnimationFrame = realRaf;
    globalThis.cancelAnimationFrame = realCancel;
  }
});
