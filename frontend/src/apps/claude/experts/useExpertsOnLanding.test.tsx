// The experts on the task chat's landing (useExpertsOnLanding.ts): which cards a folder shows, a press making the
// expert's place there and opening its chat, Back, a refused press, and the one host (the panel) whose open chat
// a reload brings back.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { ExpertHere, ExpertPlace } from "@platform/lib/expert-places";

const { useExpertsOnLanding } = await import("./useExpertsOnLanding");
type Landing = ReturnType<typeof useExpertsOnLanding>;

const place: ExpertPlace = {
  id: "ab12cd34", expert: "canvas", key: "canvas:place.ab12cd34", home: "/x/canvas/places/taxi-ab12cd34", dir: "/w/taxi", name: "taxi",
  exists: true, created: 1, last: null, facts: 0, waiting: 0, working: false, tasks_running: 0,
};
const canvas: ExpertHere = { id: "canvas", name: "Canvas", about: "Canvases", face: null, backend: "claude", model: "sonnet", effort: "medium", dir: "/w/taxi", place: null };

// What the server holds: who lives where, and whether a move-in is refused.
let living: Record<string, ExpertHere[]> = {};
let refuse = "";
const calls: string[] = [];
const realFetch = globalThis.fetch;
const g = globalThis as { fetch: unknown; sessionStorage?: unknown };
const realStorage = g.sessionStorage;
let stored: Map<string, string>;

beforeEach(() => {
  living = {}; refuse = ""; calls.length = 0;
  stored = new Map();
  g.sessionStorage = {
    getItem: (k: string) => stored.get(k) ?? null,
    setItem: (k: string, v: string) => { stored.set(k, v); },
    removeItem: (k: string) => { stored.delete(k); },
  };
  g.fetch = (url: string | URL, init?: RequestInit) => {
    const u = String(url), method = init?.method || "GET";
    const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));
    // Only this suite's two routes are answered (and counted): anything else is some other code's poller.
    if (method === "GET" && u.startsWith("/api/experts/here?path=")) {
      calls.push(`GET ${u}`);
      return json({ experts: living[decodeURIComponent(u.split("path=")[1])] || [] });
    }
    if (method === "POST" && u === "/api/experts/canvas/places") {
      calls.push(`POST ${u} ${String(init?.body)}`);
      if (refuse) return json({ error: refuse }, 400);
      const path = (JSON.parse(String(init?.body)) as { path: string }).path;
      living[path] = (living[path] || []).map((e) => (e.id === "canvas" ? { ...e, place } : e));
      return json({ place });
    }
    return Promise.reject(new Error(`unexpected ${method} ${u}`));
  };
});
const mounted: ReactTestRenderer[] = [];
afterEach(() => {
  for (const r of mounted.splice(0)) act(() => r.unmount());
  g.fetch = realFetch;
  g.sessionStorage = realStorage;
});

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
function mount(file: string | null, persist = false) {
  const out: { now: Landing } = { now: null as unknown as Landing };
  const Probe = (p: { file: string | null }) => { out.now = useExpertsOnLanding(p.file, persist); return null; };
  let r!: ReactTestRenderer;
  act(() => { r = create(createElement(Probe, { file })); });
  mounted.push(r);
  return { out, retarget: (next: string | null) => act(() => r.update(createElement(Probe, { file: next }))), unmount: () => { mounted.splice(mounted.indexOf(r), 1); act(() => r.unmount()); } };
}
const KEY = "fused.expertplace.open:/w/taxi";

test("a folder no expert lives in shows no card, and a target that is no path on disk is never asked about", async () => {
  const a = mount("/w/plain");
  await settle();
  expect(a.out.now.experts).toEqual([]);
  expect(a.out.now.chat).toBeNull();
  expect(a.out.now.restoring).toBe(false);
  expect(calls).toEqual(["GET /api/experts/here?path=%2Fw%2Fplain"]);
  mount("https://example.com/page");
  mount(null);
  await settle();
  expect(calls).toHaveLength(1);
});

test("a press makes the expert's place in the folder and opens its chat; Back returns to the landing", async () => {
  living["/w/taxi"] = [canvas];
  const a = mount("/w/taxi", true);
  await settle();
  expect(a.out.now.experts.map((e) => e.name)).toEqual(["Canvas"]);
  expect(a.out.now.chat).toBeNull();

  act(() => a.out.now.open("canvas"));
  expect(a.out.now.opening).toBe("canvas");
  await settle();
  expect(calls).toContain(`POST /api/experts/canvas/places ${JSON.stringify({ path: "/w/taxi" })}`);
  expect(a.out.now.opening).toBeNull();
  expect(a.out.now.chat?.expert.id).toBe("canvas");
  expect(a.out.now.chat?.place.key).toBe("canvas:place.ab12cd34");
  // The panel remembers it for a reload, for this tab and this target.
  expect(stored.get(KEY)).toBe("canvas");

  act(() => a.out.now.close());
  expect(a.out.now.chat).toBeNull();
  expect(stored.has(KEY)).toBe(false);
  // The place is there now: a second press opens it without asking the server to make one.
  await settle();
  const posts = calls.filter((c) => c.startsWith("POST")).length;
  act(() => a.out.now.open("canvas"));
  expect(a.out.now.chat?.place.id).toBe("ab12cd34");
  expect(calls.filter((c) => c.startsWith("POST"))).toHaveLength(posts);
});

test("a refused press says why on the card, and the landing stays", async () => {
  living["/w/taxi"] = [canvas];
  refuse = "Canvas does not live in that folder.";
  const a = mount("/w/taxi");
  await settle();
  act(() => a.out.now.open("canvas"));
  await settle();
  expect(a.out.now.chat).toBeNull();
  expect(a.out.now.refused).toEqual({ id: "canvas", text: "Canvas does not live in that folder." });
  // A second press asks again, and the old sentence goes.
  refuse = "";
  act(() => a.out.now.open("canvas"));
  expect(a.out.now.refused).toBeNull();
  await settle();
  expect(a.out.now.chat?.expert.id).toBe("canvas");
});

test("a reload brings the open chat back in the panel, and in no other host of the landing", async () => {
  living["/w/taxi"] = [{ ...canvas, place }];
  stored.set(KEY, "canvas");
  const panel = mount("/w/taxi", true);
  // Until the read answers, neither view: the landing never flashes before the chat.
  expect(panel.out.now.restoring).toBe(true);
  expect(panel.out.now.chat).toBeNull();
  const card = mount("/w/taxi");
  expect(card.out.now.restoring).toBe(false);
  await settle();
  expect(panel.out.now.restoring).toBe(false);
  expect(panel.out.now.chat?.place.id).toBe("ab12cd34");
  expect(card.out.now.chat).toBeNull();
  // The other host going away leaves the panel's memory alone; the panel's own unmount (closed, with the page
  // alive) forgets it, so the next New task there is the landing.
  card.unmount();
  expect(stored.get(KEY)).toBe("canvas");
  panel.unmount();
  expect(stored.has(KEY)).toBe(false);
});

test("a chat left open for an expert that no longer lives there falls back to the landing", async () => {
  living["/w/taxi"] = [];
  stored.set(KEY, "canvas");
  const a = mount("/w/taxi", true);
  expect(a.out.now.restoring).toBe(true);
  await settle();
  expect(a.out.now.restoring).toBe(false);
  expect(a.out.now.chat).toBeNull();
  expect(stored.has(KEY)).toBe(false);
});

test("the landing moving to another target starts over there", async () => {
  living["/w/taxi"] = [{ ...canvas, place }];
  living["/w/other"] = [{ ...canvas, dir: "/w/other", place: { ...place, id: "ffff0000", dir: "/w/other", name: "other" } }];
  const a = mount("/w/taxi", true);
  await settle();
  act(() => a.out.now.open("canvas"));
  expect(a.out.now.chat?.place.name).toBe("taxi");
  a.retarget("/w/other");
  await settle();
  // The same expert lives there too, but its chat was opened in the first folder only.
  expect(a.out.now.chat).toBeNull();
  expect(a.out.now.experts[0].place?.name).toBe("other");
  expect(stored.has(KEY)).toBe(false);
});
