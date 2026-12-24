// A RED BOT'S RETRY AND IGNORE IN ITS MENUS (D1699; owner, 2026-12-15: "only add bots right click Ignore / Retry if it
// is in that state. If not then we don't show those options"): a left-bar face's right-click (rail-menu-lib
// `botRingRows`) and the Bots page's menu (apps/bots menuIcons `menuItems`) offer them only while the bot is in
// `error`, Retry only when the banner above its composer would (its failed task's typed text known), and their
// presses are the banner's own (apps/bots state/stuck-actions).
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterAll, beforeEach, describe, expect, test } from "bun:test";

import type { MenuEntry, MenuItem } from "@platform/ui/ContextMenu";

// rail-menu-lib reaches the router, which reads `location` at module scope.
const realLocation = (globalThis as { location?: unknown }).location;
(globalThis as { location?: unknown }).location = new URL("http://x/");

// Nothing leaves the test: every call is recorded and answered here.
const realFetch = globalThis.fetch;
const calls: { method: string; url: string; body: unknown }[] = [];
let ignoreAnswer = "idle";
(globalThis as { fetch: unknown }).fetch = (url: string | URL, init?: RequestInit) => {
  const u = String(url);
  const method = init?.method || "GET";
  calls.push({ method, url: u, body: init?.body ? JSON.parse(String(init.body)) : undefined });
  const body = u.endsWith("/ignore") ? { ok: true, status: ignoreAnswer }
    : u.startsWith("/api/bots?") ? { ts: 1, usage: null, imessage: null, bots: [] }
    : u.startsWith("/api/experts") ? []
    : { ok: true };
  return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } }));
};

const { botRingRows } = await import("@shell/rail-menu-lib");
const { menuItems } = await import("@apps/bots/components/menuIcons");
const { botStuck } = await import("@apps/bots/lib/derive");
const { setState, eventsOf, resetPollForTests } = await import("@apps/bots/state/store");
const { resetBotsPulseForTests } = await import("@platform/lib/botsPulse");
resetPollForTests();

afterAll(() => {
  setState({ bots: [], sel: null, events: {}, cursors: {}, seen: {} });
  resetBotsPulseForTests();
  (globalThis as { fetch: unknown }).fetch = realFetch;
  (globalThis as { location?: unknown }).location = realLocation;
});

const TASK = "Check the price of the blue kettle";
type Ev = { seq: number; ts: number; role: string; text: string; via?: { kind: string } };
const typed: Ev[] = [{ seq: 1, ts: 1, role: "user", text: TASK }, { seq: 2, ts: 2, role: "error", text: "TimeoutError" }];
const routine: Ev[] = [{ seq: 1, ts: 1, role: "user", text: TASK, via: { kind: "routine" } }, { seq: 2, ts: 2, role: "error", text: "boom" }];

/** The bots store as the right-click left it: this bot, its events. */
function seed(status: string, events: Ev[] = typed, extra: Record<string, unknown> = {}) {
  const bot = { id: "kettle", name: "Kettle", status, task: TASK, note: "TimeoutError", seq: events.length, events: [], ...extra };
  setState({ bots: [bot] as never, events: { kettle: events } as never, cursors: { kettle: events.length }, seen: {} });
  return { id: "kettle", name: "Kettle", status, seq: events.length, ...extra };
}

const labels = (items: readonly (MenuEntry | "hr" | { label: string })[]): string[] => items.map((i) => (i === "separator" || i === "hr" ? "—" : i.label));
const item = (items: MenuEntry[], label: string): MenuItem => {
  const found = items.find((i): i is MenuItem => i !== "separator" && i.label === label);
  if (!found) throw new Error(`no "${label}" in [${labels(items).join(", ")}]`);
  return found;
};
const on = { onOpen: () => {}, onOpenPage: () => {} };
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((ok) => setTimeout(ok, 0)); };

beforeEach(() => { calls.length = 0; ignoreAnswer = "idle"; resetPollForTests(); });

describe("a left-bar face's right-click (botRingRows)", () => {
  test("a bot in error: Retry and Ignore, right after the opens", () => {
    expect(labels(botRingRows(seed("error"), on))).toEqual(["Open", "Open in Bots", "—", "Retry", "Ignore", "—", "Pin"]);
  });

  test("not in that state, not shown: idle, running, waiting, paused", () => {
    for (const st of ["idle", "running", "waiting", "paused"]) {
      const rows = labels(botRingRows(seed(st), on));
      expect(rows).not.toContain("Retry");
      expect(rows).not.toContain("Ignore");
    }
  });

  test("Retry only where the banner offers it: a routine's failed task gets Ignore alone", () => {
    expect(labels(botRingRows(seed("error", routine), on))).toEqual(["Open", "Open in Bots", "—", "Ignore", "—", "Pin"]);
  });

  test("the pulse's word wins over a store a poll behind", () => {
    const row = seed("running");
    expect(labels(botRingRows({ ...row, status: "error" }, on))).toContain("Retry");
  });

  test("an open menu keeps the Retry it opened with: a late poll adds no row", () => {
    expect(labels(botRingRows(seed("error"), on, null))).toEqual(["Open", "Open in Bots", "—", "Ignore", "—", "Pin"]);
  });

  test("an expert never gets them", () => {
    const rows = labels(botRingRows({ ...seed("error"), expert: true }, on));
    expect(rows).not.toContain("Ignore");
  });

  test("Ignore is the banner's press: the ignore route, then the read mark", async () => {
    item(botRingRows(seed("error"), on), "Ignore").onClick?.();
    await settle();
    const posts = calls.filter((c) => c.method === "POST").map((c) => c.url);
    expect(posts[0]).toBe("/api/bots/kettle/ignore");
    expect(posts).toContain("/api/bots/kettle/seen");
  });

  test("Retry sends the failed task's own text again, and nothing else", async () => {
    item(botRingRows(seed("error"), on), "Retry").onClick?.();
    await settle();
    const send = calls.find((c) => c.method === "POST" && c.url === "/api/bots/kettle/send");
    expect((send?.body as { text?: string })?.text).toBe(TASK);
    expect((send?.body as { same_screen?: boolean })?.same_screen).toBe(true); // its page note goes with it
    expect(calls.some((c) => c.url.endsWith("/ignore"))).toBe(false);
  });
});

describe("the Bots page's menu (menuItems)", () => {
  const page = (status: string, events: Ev[] = typed) => {
    seed(status, events);
    const b = { id: "kettle", name: "Kettle", status, task: TASK, note: "x", seq: 2, events: [] } as never;
    return labels(menuItems(b, { stuck: botStuck(b, eventsOf("kettle")) }));
  };

  test("a bot in error leads with Retry and Ignore", () => {
    expect(page("error").slice(0, 3)).toEqual(["Retry", "Ignore", "—"]);
  });

  test("Ignore alone when the failed task cannot be sent again", () => {
    expect(page("error", routine).slice(0, 2)).toEqual(["Ignore", "—"]);
  });

  test("any other state: neither", () => {
    for (const st of ["idle", "running", "waiting", "paused"]) {
      expect(page(st)).not.toContain("Retry");
      expect(page(st)).not.toContain("Ignore");
    }
  });

  test("the preview's ☰ keeps Open live view first", () => {
    seed("error");
    const b = { id: "kettle", name: "Kettle", status: "error", task: TASK, note: "x", seq: 2, events: [] } as never;
    expect(labels(menuItems(b, { live: true, stuck: botStuck(b, eventsOf("kettle")) })).slice(0, 4))
      .toEqual(["Open live view", "—", "Retry", "Ignore"]);
  });
});
