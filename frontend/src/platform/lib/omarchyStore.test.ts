// refreshOmarchy ordering: overlapping fetches resolve out of order.
import { afterAll, beforeEach, expect, test } from "bun:test";

import { omarchyState, refreshOmarchy, resetOmarchyForTests } from "./omarchyStore";

const g = globalThis as unknown as Record<string, unknown>;
const saved = ["localStorage", "fetch"].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
afterAll(() => {
  for (const [k, d] of saved) {
    if (d) Object.defineProperty(globalThis, k, d);
    else delete g[k];
  }
});

const store = new Map<string, string>();
g.localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};

const reply = (bg: string, generation: string) => ({
  ok: true,
  json: async () => ({
    available: true, live: true, generation, mode: "dark", colors: { background: bg, foreground: "#ffffff" },
  }),
});

beforeEach(() => {
  store.clear();
  resetOmarchyForTests();
});

test("an older fetch that resolves last leaves the newer palette in place", async () => {
  const pending: Array<(v: unknown) => void> = [];
  g.fetch = () => new Promise((res) => pending.push(res));
  const first = refreshOmarchy();
  const second = refreshOmarchy();
  pending[1](reply("#222222", "new"));
  await second;
  pending[0](reply("#111111", "old"));
  await first;
  expect(omarchyState().palette?.colors.background).toBe("#222222");
  expect(JSON.parse(store.get("fused-render:omarchy-theme")!).palette.colors.background).toBe("#222222");
});
