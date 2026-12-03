import { describe, expect, test } from "bun:test";

import { createEmbedNodeAt } from "./canvas-node-at";

const ORIGIN = "https://www.fused.io";

function frameWin() {
  const posted: Array<{ data: { type: string; req: number; x: number; y: number }; origin: string }> = [];
  const win = {
    postMessage: (data: { type: string; req: number; x: number; y: number }, origin: string) =>
      posted.push({ data, origin }),
  } as unknown as Window;
  return { win, posted };
}

describe("createEmbedNodeAt — the workbench's 'which node is at this point' (D1574)", () => {
  test("never asked before a hello says nodeAt: true, and again not after a hello that does not", async () => {
    const f = frameWin();
    const n = createEmbedNodeAt({ timeoutMs: 20 });
    expect(await n.ask(f.win, ORIGIN, 1, 2, false)).toBeNull();
    n.hello({ type: "fused-embed-hello", capture: ["canvas", "udf", "rects"] });
    expect(await n.ask(f.win, ORIGIN, 1, 2, false)).toBeNull();
    expect(f.posted).toHaveLength(0);
    n.hello({ type: "fused-embed-hello", nodeAt: true });
    void n.ask(f.win, ORIGIN, 1, 2, false);
    expect(f.posted).toHaveLength(1);
    // A reload into an older build says so on its hello.
    n.hello({ type: "fused-embed-hello" });
    expect(await n.ask(f.win, ORIGIN, 1, 2, false)).toBeNull();
    expect(f.posted).toHaveLength(1);
  });

  test("posts the point at the exact origin; several out at once, each settled by its own req", async () => {
    const f = frameWin();
    const n = createEmbedNodeAt({ timeoutMs: 200 });
    n.hello({ nodeAt: true });
    const a = n.ask(f.win, ORIGIN, 10, 20, false);
    const b = n.ask(f.win, ORIGIN, 30, 40, false);
    expect(f.posted.map((p) => [p.data.type, p.data.x, p.data.y, p.origin])).toEqual([
      ["fused-embed-node-at", 10, 20, ORIGIN],
      ["fused-embed-node-at", 30, 40, ORIGIN],
    ]);
    const [ra, rb] = f.posted.map((p) => p.data.req);
    n.answer({ type: "fused-embed-node-at-done", req: rb, node: { name: "inputs", kind: "folder", folder: "raw" } });
    n.answer({ type: "fused-embed-node-at-done", req: ra, node: { name: "load", kind: "udf" } });
    expect(await a).toEqual({ name: "load", kind: "udf" });
    expect(await b).toEqual({ name: "inputs", kind: "folder", folder: "raw" });
  });

  test("an answer is validated; a late or unknown req changes nothing", async () => {
    const f = frameWin();
    const n = createEmbedNodeAt({ timeoutMs: 10 });
    n.hello({ nodeAt: true });
    const bad = n.ask(f.win, ORIGIN, 1, 1, false);
    n.answer({ req: f.posted[0].data.req, node: { name: "", kind: "udf" } });
    expect(await bad).toBeNull();
    const late = n.ask(f.win, ORIGIN, 1, 1, false);
    expect(await late).toBeNull(); // the wait ran out
    n.answer({ req: f.posted[1].data.req, node: { name: "x", kind: "udf" } }); // no throw, nothing to settle
    n.answer({ req: "1", node: null });
    n.answer(null);
  });

  test("null at once: no frame, no origin, a hidden tab, a point that is not a number", async () => {
    const f = frameWin();
    const n = createEmbedNodeAt({ timeoutMs: 50 });
    n.hello({ nodeAt: true });
    expect(await n.ask(null, ORIGIN, 1, 1, false)).toBeNull();
    expect(await n.ask(f.win, null, 1, 1, false)).toBeNull();
    expect(await n.ask(f.win, ORIGIN, 1, 1, true)).toBeNull();
    expect(await n.ask(f.win, ORIGIN, Number.NaN, 1, false)).toBeNull();
    expect(f.posted).toHaveLength(0);
  });
});
