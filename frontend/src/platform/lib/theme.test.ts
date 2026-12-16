// Colour presets: orthogonal to the System/Light/Dark pref. Pins the storage
// contract and that applying a preset only ever touches `data-theme-name`.
import { afterAll, beforeEach, expect, test } from "bun:test";

import { installDomShim } from "./testDomShim";

installDomShim();

const store = new Map<string, string>();
const attrs = new Map<string, string>();
const g = globalThis as unknown as Record<string, unknown>;
// bun runs every suite in ONE process on one `globalThis`: put back whatever
// was there (or nothing) so the stubs below never leak into other files.
const saved = ["localStorage", "document", "fetch", "WebSocket"].map(
  (k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const,
);
afterAll(() => {
  for (const [k, d] of saved) {
    if (d) Object.defineProperty(globalThis, k, d);
    else delete g[k];
  }
});
const workingStorage = {
  getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};
g.localStorage = workingStorage;
g.document = {
  documentElement: {
    setAttribute: (k: string, v: string) => void attrs.set(k, v),
    removeAttribute: (k: string) => void attrs.delete(k),
    getAttribute: (k: string) => (attrs.has(k) ? attrs.get(k)! : null),
  },
};

const theme = await import("./theme");

beforeEach(() => {
  g.localStorage = workingStorage; // a test may have swapped in a throwing one
  store.clear();
  attrs.clear();
});

test("preset list leads with default and has the three ids", () => {
  expect(theme.THEME_PRESETS.map((p) => p.id)).toEqual([
    "default",
    "high-contrast",
    "midnight",
  ]);
  expect(theme.PRESET_KEY).toBe("fused-render:theme-preset");
});

test("load falls back to default for absent or unknown values", () => {
  expect(theme.loadThemePreset()).toBe("default");
  store.set(theme.PRESET_KEY, "bogus");
  expect(theme.loadThemePreset()).toBe("default");
  store.set(theme.PRESET_KEY, "nord");
  expect(theme.loadThemePreset()).toBe("default");
  store.set(theme.PRESET_KEY, "midnight");
  expect(theme.loadThemePreset()).toBe("midnight");
});

test("appearance defaults to dark when nothing (or junk) is saved", () => {
  expect(theme.DEFAULT_THEME_PREF).toBe("dark");
  expect(theme.loadThemePref()).toBe("dark");
  expect(theme.resolveTheme(theme.loadThemePref())).toBe("dark");
  store.set(theme.THEME_KEY, "bogus");
  expect(theme.loadThemePref()).toBe("dark");
  store.set(theme.THEME_KEY, "system");
  expect(theme.loadThemePref()).toBe("system");
  store.set(theme.THEME_KEY, "light");
  expect(theme.loadThemePref()).toBe("light");
});

test("setThemePreset persists, applies data-theme-name, leaves data-theme alone", () => {
  attrs.set("data-theme", "light");
  theme.setThemePreset("midnight");
  expect(store.get(theme.PRESET_KEY)).toBe("midnight");
  expect(attrs.get("data-theme-name")).toBe("midnight");
  expect(attrs.get("data-theme")).toBe("light");
  expect(store.has(theme.THEME_KEY)).toBe(false);
});

test("applyPreset(default) clears the attribute", () => {
  theme.applyPreset("high-contrast");
  expect(attrs.get("data-theme-name")).toBe("high-contrast");
  theme.applyPreset("default");
  expect(attrs.has("data-theme-name")).toBe(false);
});

test("a throwing localStorage degrades to default and does not throw on write", () => {
  g.localStorage = {
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("blocked");
    },
  };
  expect(theme.loadThemePreset()).toBe("default");
  expect(() => theme.setThemePreset("high-contrast")).not.toThrow();
  expect(attrs.get("data-theme-name")).toBe("high-contrast");
});

// ---------------------------------------------------------------- omarchy

const omarchyStore = await import("./omarchyStore");

const LATTE = {
  available: true,
  name: "catppuccin-latte",
  generation: "1",
  watch_path: "/h/.local/state/omarchy/current/theme.generation",
  mode: "light",
  colors: { background: "#eff1f5", foreground: "#4c4f69", accent: "#1e66f5" },
};

function stubFetch(reply: unknown) {
  g.fetch = async () => ({ ok: true, json: async () => reply });
}

test("omarchy is a stored preset id but is not in the static list", () => {
  expect(theme.THEME_PRESETS.map((p) => p.id)).not.toContain("omarchy");
  store.set(theme.PRESET_KEY, "omarchy");
  expect(theme.loadThemePreset()).toBe("omarchy");
});

test("under the omarchy preset the palette's mode overrides the appearance pref", async () => {
  omarchyStore.resetOmarchyForTests();
  stubFetch(LATTE);
  store.set(theme.THEME_KEY, "dark");
  store.set(theme.PRESET_KEY, "omarchy");
  expect(theme.resolveTheme("dark")).toBe("dark"); // mode not known yet
  await omarchyStore.refreshOmarchy();
  expect(theme.resolveTheme("dark")).toBe("light");
  expect(theme.resolveTheme("system")).toBe("light");
  store.set(theme.PRESET_KEY, "midnight");
  expect(theme.resolveTheme("dark")).toBe("dark");
});

test("a successful refresh caches the css and mode for the pre-paint bootstrap", async () => {
  omarchyStore.resetOmarchyForTests();
  stubFetch(LATTE);
  await omarchyStore.refreshOmarchy();
  const cached = JSON.parse(store.get(omarchyStore.OMARCHY_CACHE_KEY)!);
  expect(cached.mode).toBe("light");
  expect(cached.css).toContain(':root[data-theme-name="omarchy"]');
  expect(cached.css).toContain("--bg: #eff1f5;");
});

test("the default theme (live: false) is available, caches its css and is not live", async () => {
  omarchyStore.resetOmarchyForTests();
  stubFetch({ ...LATTE, live: false, watch_path: null, name: "tokyo-night" });
  const s = await omarchyStore.refreshOmarchy();
  expect(s.available).toBe(true);
  expect(omarchyStore.omarchyLive()).toBe(false);
  const cached = JSON.parse(store.get(omarchyStore.OMARCHY_CACHE_KEY)!);
  expect(cached.palette.live).toBe(false);
  expect(cached.css).toContain("--omarchy-live: 0;");
  expect(cached.css).not.toContain("--app-font:");
});

test("a reply without `live` is a live theme", async () => {
  omarchyStore.resetOmarchyForTests();
  stubFetch(LATTE);
  await omarchyStore.refreshOmarchy();
  expect(omarchyStore.omarchyLive()).toBe(true);
});

test("a failed request keeps the state; unavailable is believed once it repeats", async () => {
  omarchyStore.resetOmarchyForTests();
  stubFetch(LATTE);
  await omarchyStore.refreshOmarchy();
  g.fetch = async () => {
    throw new Error("offline");
  };
  await omarchyStore.refreshOmarchy();
  expect(omarchyStore.omarchyState().available).toBe(true);
  expect(store.has(omarchyStore.OMARCHY_CACHE_KEY)).toBe(true);
  // One unreadable answer (a theme switch caught mid-write) changes nothing.
  stubFetch({ available: false });
  await omarchyStore.refreshOmarchy();
  expect(omarchyStore.omarchyState().available).toBe(true);
  expect(store.has(omarchyStore.OMARCHY_CACHE_KEY)).toBe(true);
  stubFetch(LATTE);
  await omarchyStore.refreshOmarchy();
  stubFetch({ available: false });
  await omarchyStore.refreshOmarchy();
  await omarchyStore.refreshOmarchy();
  expect(omarchyStore.omarchyState().available).toBe(true);
  await omarchyStore.refreshOmarchy();
  expect(omarchyStore.omarchyState().available).toBe(false);
  expect(omarchyStore.omarchyMode()).toBeNull();
  expect(store.has(omarchyStore.OMARCHY_CACHE_KEY)).toBe(false);
});

test("the first answer being unavailable is believed at once", async () => {
  omarchyStore.resetOmarchyForTests();
  store.delete(omarchyStore.OMARCHY_CACHE_KEY);
  stubFetch({ available: false });
  await omarchyStore.refreshOmarchy();
  expect(omarchyStore.omarchyState().available).toBe(false);
});

test("the style element exists only while omarchy is active", async () => {
  omarchyStore.resetOmarchyForTests();
  const els = new Map<string, { id: string; textContent: string; remove(): void }>();
  (g.document as Record<string, unknown>).head = {
    appendChild: (el: { id: string }) => void els.set(el.id, el as never),
  };
  (g.document as Record<string, unknown>).getElementById = (id: string) => els.get(id) ?? null;
  (g.document as Record<string, unknown>).createElement = () => {
    const el = { id: "", textContent: "", remove: () => void els.delete(el.id) };
    return el;
  };
  stubFetch(LATTE);
  g.WebSocket = class {
    close() {}
  };
  omarchyStore.setOmarchyActive(true);
  await omarchyStore.refreshOmarchy();
  expect(els.get(omarchyStore.OMARCHY_STYLE_ID)?.textContent).toContain("--bg: #eff1f5;");
  omarchyStore.setOmarchyActive(false);
  expect(els.has(omarchyStore.OMARCHY_STYLE_ID)).toBe(false);
});
