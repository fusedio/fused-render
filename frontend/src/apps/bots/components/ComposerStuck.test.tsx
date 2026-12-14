// A red bot's banner in its composer (D1655): Retry only for a plain typed task whose words are known, an Ignore the
// server answered with the bot still in `error` is not landed (the banner stays and says why), and the banner belongs
// to its bot — a chat that swaps bots under one Composer never shows the last bot's press.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createElement, createRef } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { Bot, BotEvent } from "../lib/api";
import { IGNORE_NOT_LANDED } from "../lib/derive";
import { setState } from "../state/store";

const { Composer } = await import("./Composer");

const realFetch = globalThis.fetch;
let answer: (url: string) => Promise<Response> = () => Promise.resolve(json({ ok: true }));
const posted: string[] = [];
function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}
(globalThis as { fetch: unknown }).fetch = (url: string | URL, init?: RequestInit) => {
  const u = String(url);
  if ((init?.method || "GET") === "POST") posted.push(u);
  if (u.startsWith("/api/bots?") || u.startsWith("/api/bots/pulse")) return Promise.resolve(json({ ts: 1, usage: null, imessage: null, bots: [] }));
  return answer(u);
};
afterAll(() => { (globalThis as { fetch: unknown }).fetch = realFetch; });

const bot = (p: Partial<Bot>): Bot => ({ id: "a", name: "A", model: "sonnet", effort: "low", status: "error", seq: 3, events: [], note: "boom", task: "find a laptop", updated: 1, ...p });
const ev = (seq: number, role: BotEvent["role"], text: string, more: Partial<BotEvent> = {}): BotEvent => ({ seq, ts: seq, role, text, ...more });

const mounted: ReactTestRenderer[] = [];
afterEach(() => { for (const r of mounted.splice(0)) act(() => r.unmount()); });
const seed = (events: Record<string, BotEvent[]>) => act(() => setState({ events }));

function mount(b: Bot) {
  const threadRef = createRef<HTMLDivElement>();
  const el = (x: Bot) => createElement(Composer, { b: x, reply: null, setReply: () => {}, threadRef });
  let r!: ReactTestRenderer;
  act(() => { r = create(el(b)); });
  mounted.push(r);
  return { r, swap: (x: Bot) => act(() => r.update(el(x))) };
}
const banner = (r: ReactTestRenderer) => r.root.findAll((n) => n.type === "div" && n.props["data-stuck-banner"] !== undefined);
const stuckButtons = (r: ReactTestRenderer) => r.root.findAll((n) => n.type === "button" && n.props.className === "stuck-banner-btn");
const words = (r: ReactTestRenderer) => stuckButtons(r).map((b) => String(b.props.children));
const line = (r: ReactTestRenderer) => r.root.find((n) => n.type === "span" && String(n.props.className).startsWith("stuck-banner-line"));

describe("the red bot's banner in Composer", () => {
  test("Retry only when the failed task is the typed line itself", () => {
    seed({ a: [ev(1, "user", "find a laptop"), ev(2, "error", "boom")], b: [ev(1, "user", "check prices", { via: { kind: "routine", addr: "r1" } }), ev(2, "error", "x")] });
    const { r, swap } = mount(bot({}));
    expect(words(r)).toEqual(["Retry", "Ignore"]);
    // A routine's task: its label is all the bot row knows, so no Retry.
    swap(bot({ id: "b", task: "check prices" }));
    expect(words(r)).toEqual(["Ignore"]);
  });

  test("an Ignore answered with the bot still in error is not landed: the banner stays and says why", async () => {
    seed({ a: [] });
    answer = () => Promise.resolve(json({ ok: true, status: "error" }));
    const { r } = mount(bot({}));
    await act(async () => { stuckButtons(r).find((b) => b.props.children === "Ignore")!.props.onClick(); });
    await act(async () => { await new Promise((ok) => setTimeout(ok, 0)); });
    expect(posted).toContain("/api/bots/a/ignore");
    expect(banner(r).length).toBe(1);
    expect(line(r).props.children).toBe(IGNORE_NOT_LANDED);
    expect(stuckButtons(r).every((b) => !b.props.disabled)).toBe(true);
  });

  test("a refused Retry says the server's words, not its JSON", async () => {
    seed({ a: [ev(1, "user", "find a laptop"), ev(2, "error", "boom")] });
    answer = (u) => Promise.resolve(u.endsWith("/send")
      ? new Response('{"detail":"busy"}', { status: 409, statusText: "Conflict", headers: { "Content-Type": "application/json" } })
      : json({ ok: true }));
    const { r } = mount(bot({}));
    await act(async () => { stuckButtons(r).find((b) => b.props.children === "Retry")!.props.onClick(); });
    await act(async () => { await new Promise((ok) => setTimeout(ok, 0)); });
    expect(line(r).props.children).toBe("Retry did not go through: busy");
  });

  test("keyed by its bot: another bot in the same Composer never wears the last one's press", async () => {
    seed({ a: [], b: [] });
    let release!: () => void;
    answer = () => new Promise((ok) => { release = () => ok(json({ ok: true, status: "idle" })); });
    const { r, swap } = mount(bot({}));
    act(() => { stuckButtons(r).find((b) => b.props.children === "Ignore")!.props.onClick(); });
    expect(words(r)).toEqual(["Ignoring…"]);
    // Same stamp shape, same moment — only the bot differs.
    swap(bot({ id: "b", updated: 1 }));
    expect(words(r)).toEqual(["Ignore"]);
    expect(stuckButtons(r).every((b) => !b.props.disabled)).toBe(true);
    await act(async () => { release(); await new Promise((ok) => setTimeout(ok, 0)); });
    // Bot A's press landing does not hide bot B's banner.
    expect(banner(r).length).toBe(1);
  });
});
