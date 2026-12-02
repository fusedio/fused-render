// A prefs PUT answered after a newer write was heard is superseded (the in-app search's recorder, SPEC §57).
import { afterEach, expect, test } from "bun:test";
import { prefsSuperseded, putSearchHotkey, resetPrefsChannelForTests, type Prefs } from "./api";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  resetPrefsChannelForTests();
});

test("older than an answer already seen: superseded; the newest, or one with no revision, is not", async () => {
  resetPrefsChannelForTests();
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ revision: 5, search: { hotkey: "shift+cmd+f" } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as unknown as typeof fetch;
  const p = await putSearchHotkey("shift+cmd+f");
  expect(prefsSuperseded(p)).toBe(false);
  expect(prefsSuperseded({ revision: 4 } as Prefs)).toBe(true);
  expect(prefsSuperseded({ revision: 6 } as Prefs)).toBe(false);
  expect(prefsSuperseded({} as Prefs)).toBe(false);
});
