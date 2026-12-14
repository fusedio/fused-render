// The red chat's banner (D1654, D1655): a press shows progress and holds every
// button until it lands; a refusal is said in the banner; a landed press hides
// it until the state it was about changes.
import { installDomShim } from "@platform/lib/testDomShim";

installDomShim();

import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

const { StuckBanner, StuckNotLanded } = await import("./StuckBanner");
import type { StuckAction } from "./StuckBanner";

function deferred() {
  let ok!: () => void;
  let no!: (e: Error) => void;
  const p = new Promise<void>((a, b) => {
    ok = a;
    no = b;
  });
  return { p, ok, no };
}

const buttons = (r: ReactTestRenderer) => r.root.findAllByType("button");
const words = (r: ReactTestRenderer) => buttons(r).map((b) => String(b.props.children));
const line = (r: ReactTestRenderer) => r.root.find((n) => n.type === "span" && String(n.props.className).startsWith("stuck-banner-line"));

function mount(actions: StuckAction[], stamp = "a") {
  let r!: ReactTestRenderer;
  act(() => {
    r = create(createElement(StuckBanner, { line: "This task stopped with an error.", actions, stamp }));
  });
  const restamp = (s: string) =>
    act(() => r.update(createElement(StuckBanner, { line: "This task stopped with an error.", actions, stamp: s })));
  return { r, restamp };
}

describe("StuckBanner", () => {
  test("a press shows progress on its button, holds both, and the banner goes when it lands", async () => {
    const d = deferred();
    let calls = 0;
    const { r, restamp } = mount([
      { label: "Retry", busyLabel: "Retrying…", run: () => { calls++; return d.p; } },
      { label: "Mark as archived", busyLabel: "Archiving…", run: async () => {} },
    ]);
    expect(words(r)).toEqual(["Retry", "Mark as archived"]);
    act(() => buttons(r)[0].props.onClick());
    expect(words(r)).toEqual(["Retrying…", "Mark as archived"]);
    expect(buttons(r).every((b) => b.props.disabled)).toBe(true);
    // A second press while the first is in flight does nothing.
    act(() => buttons(r)[0].props.onClick());
    act(() => buttons(r)[1].props.onClick());
    expect(calls).toBe(1);
    await act(async () => d.ok());
    expect(r.toJSON()).toBeNull();
    // A new state of the same kind (the run broke again) brings it back.
    restamp("b");
    expect(words(r)).toEqual(["Retry", "Mark as archived"]);
  });

  test("a refusal is said in the banner and frees the buttons", async () => {
    const { r, restamp } = mount([
      { label: "Ignore", busyLabel: "Ignoring…", run: async () => { throw new Error("server said no"); } },
    ]);
    await act(async () => buttons(r)[0].props.onClick());
    expect(line(r).props.children).toBe("Ignore did not go through: server said no");
    expect(buttons(r)[0].props.disabled).toBe(false);
    // A new state is a new banner: the old refusal no longer applies.
    restamp("b");
    expect(line(r).props.children).toBe("This task stopped with an error.");
  });

  test("an answer that did not move the state is not landed: the banner stays and says it plainly", async () => {
    const { r } = mount([
      { label: "Ignore", busyLabel: "Ignoring…", run: async () => { throw new StuckNotLanded("The bot is still finishing. Try again in a moment."); } },
    ]);
    await act(async () => buttons(r)[0].props.onClick());
    expect(r.toJSON()).not.toBeNull();
    expect(line(r).props.children).toBe("The bot is still finishing. Try again in a moment.");
    expect(buttons(r)[0].props.disabled).toBe(false);
  });

  test("keyed by its subject, a new bot or task starts with no press in flight", () => {
    const d = deferred();
    const el = (key: string) => createElement(StuckBanner, { key, line: "x", actions: [{ label: "Retry", busyLabel: "Retrying…", run: () => d.p }], stamp: "s" });
    let r!: ReactTestRenderer;
    act(() => { r = create(el("bot-a")); });
    act(() => buttons(r)[0].props.onClick());
    expect(words(r)).toEqual(["Retrying…"]);
    act(() => r.update(el("bot-b")));
    expect(words(r)).toEqual(["Retry"]);
    expect(buttons(r)[0].props.disabled).toBe(false);
  });

  test("no action, no banner", () => {
    const { r } = mount([]);
    expect(r.toJSON()).toBeNull();
  });
});
