// Settings › Keyboard › "Open search" follows the stored chord (SPEC §57): another window's write — including the
// one that superseded this window's own PUT — moves the row, taking only `search` from the channel's payload.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterEach, expect, test } from "bun:test";
import { act, create } from "react-test-renderer";
import { createElement } from "react";
import type { Prefs } from "@platform/lib/api";

const { resetPrefsChannelForTests } = await import("@platform/lib/api");
const { SearchHotkeyControl } = await import("./general");

afterEach(() => resetPrefsChannelForTests());

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 20));

test("a newer search key heard on the prefs channel reaches onChange, merged onto the page's prefs", async () => {
  resetPrefsChannelForTests();
  const prefs = { search: { hotkey: "cmd+k" }, launcher: { available: false }, reader: { enabled: true } } as unknown as Prefs;
  const seen: Prefs[] = [];
  let r!: ReturnType<typeof create>;
  await act(async () => {
    r = create(createElement(SearchHotkeyControl, { prefs, onChange: (p: Prefs) => seen.push(p) }));
  });
  const post = (p: unknown) => {
    const ch = new BroadcastChannel("fused-render:prefs");
    ch.postMessage({ prefs: p });
    ch.close();
  };
  post({ revision: 7, search: { hotkey: "shift+cmd+f" }, reader: { enabled: false } });
  await act(tick);
  expect(seen.length).toBe(1);
  expect(seen[0].search).toEqual({ hotkey: "shift+cmd+f" });
  // Only `search` is taken: the rest is the page's own.
  expect((seen[0] as unknown as { reader: { enabled: boolean } }).reader.enabled).toBe(true);
  // A write that did not change the key the row shows: nothing.
  post({ revision: 8, search: { hotkey: "cmd+k" } });
  await act(tick);
  expect(seen.length).toBe(1);
  await act(async () => r.unmount());
});
