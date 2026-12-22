import { describe, expect, test } from "bun:test";
import type { Prefs } from "@platform/lib/api";
import {
  GROUPS,
  NAV_SECTIONS,
  SETTINGS,
  navSections,
  searchableSettings,
  legacyTabTarget,
  resolveGroup,
  sectionsOf,
  unavailableReason,
  visibleGroups,
  visibleSettings,
  type DeviceFeature,
  type SettingsContext,
} from "./registry";
import { matchedVia, searchSettings as searchTokens, splitLabel, tokenize } from "./search";

const searchSettings = (entries: Parameters<typeof searchTokens>[0], q: string) => searchTokens(entries, tokenize(q));

function ctx(over: Partial<SettingsContext> = {}, prefs: Partial<Prefs> = {}): SettingsContext {
  return {
    mac: true,
    claudeConfig: false,
    prefs: {
      native_windows: { available: true, enabled: true },
      launcher: { available: true },
      agents: { claude: true, copilot: false, codex: false, gemini: false, default: "claude" },
      ...prefs,
    } as unknown as Prefs,
    ...over,
  };
}

describe("the registry", () => {
  test("ids are unique and every group is a known one", () => {
    const ids = SETTINGS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    const groupIds = new Set(GROUPS.map((g) => g.id));
    for (const s of SETTINGS) expect(groupIds.has(s.group)).toBe(true);
  });

  test("the three old tab ids still name a group, so old links land", () => {
    for (const tab of ["ai", "indexing", "lan"]) {
      expect(GROUPS.some((g) => g.id === tab)).toBe(true);
    }
  });

  test("every group sits under a nav section, in the sidebar's order", () => {
    const order = NAV_SECTIONS.map((s) => s.id);
    expect(order).toEqual(["app", "agents", "apps", "developer"]);
    for (const g of GROUPS) expect(order).toContain(g.nav);
    // Groups are listed section by section — the nav never splits a section.
    const seen = GROUPS.map((g) => order.indexOf(g.nav));
    expect([...seen].sort((a, b) => a - b)).toEqual(seen);
    expect(navSections(GROUPS).map((s) => [s.section.id, s.groups.map((g) => g.id)])).toEqual([
      ["app", ["general", "integrations", "features"]],
      ["agents", ["ai", "tasks", "claude-cli"]],
      ["apps", ["apps", "indexing", "lan"]],
      ["developer", ["advanced"]],
    ]);
  });

  test("the retired settings are gone", () => {
    const ids = SETTINGS.map((s) => s.id as string);
    for (const gone of ["menubar-pin", "check-updates", "default-model", "phone"]) {
      expect(ids).not.toContain(gone);
    }
  });

  test("a group split into sections draws none of one row", () => {
    // Everything a Mac with ~/.claude can show, every parent switch off.
    const rows = visibleSettings(ctx({ claudeConfig: true }, { chromium_windows: { available: true } } as Partial<Prefs>));
    for (const g of GROUPS) {
      const sections = sectionsOf(rows, g.id);
      if (sections.length < 2) continue;
      for (const sec of sections) {
        // Integrations > Fused Workbench is its switch alone while that switch
        // is off (the environment rows wait for it): the one accepted exception.
        if (g.id === "integrations" && sec.section === "Fused Workbench") continue;
        expect([g.id, sec.section, sec.entries.length >= 2]).toEqual([g.id, sec.section, true]);
      }
    }
  });

  test("a child row always follows a row of its own section", () => {
    SETTINGS.forEach((s, i) => {
      if (!("child" in s)) return;
      expect(i).toBeGreaterThan(0);
      expect(SETTINGS[i - 1].section).toBe(s.section);
    });
  });
});

describe("visibility", () => {
  test("child rows are hidden until their parent is on", () => {
    const ids = (prefs: Partial<Prefs>) => visibleSettings(ctx({}, prefs)).map((e) => e.id as string);
    const children = ["call-params", "call-retention"];
    for (const c of children) expect(ids({})).not.toContain(c);
    const on = ids({ calls: { effective_enabled: true } } as unknown as Partial<Prefs>);
    for (const c of children) expect(on).toContain(c);
    // …but search still finds them.
    const pool = searchableSettings(ctx());
    expect(searchSettings(pool, "retention").map((e) => e.id)).toEqual(["call-retention"]);
  });

  test("the rail's own switches are top-level rows: the rail, favourites and the shared header are always on", () => {
    const ids = visibleSettings(ctx({}, { canvases: { enabled: false } } as Partial<Prefs>)).map((s) => s.id as string);
    for (const gone of ["canvases-rail-peek", "tasks-favourites", "tasks-unified-head"]) expect(ids).not.toContain(gone);
  });

  test("the rail's extras, capped sections, the left sidebar preview, experts and breakouts are always on (or gone): no switches", () => {
    const all = SETTINGS.map((s) => s.id as string);
    for (const gone of ["tasks-icons", "rail-mode-doors", "rail-expand", "rail-free-pins", "rail-extras", "rail-section-cap", "left-rail-peek", "experts", "breakout"])
      expect(all).not.toContain(gone);
  });

  test("the nav has no Claude Code section; it is the Claude Code page", () => {
    const nav = navSections(visibleGroups(visibleSettings(ctx({ claudeConfig: true })))).map((s) => s.section.id);
    expect(nav).toEqual(["app", "agents", "apps", "developer"]);
  });

  test("Sharing & sync is one card, Remix its only Community row (the store and the loop are always on)", () => {
    const secs = sectionsOf(visibleSettings(ctx()), "apps");
    expect(secs.map((s) => s.section)).toEqual(["Sharing & sync"]);
    expect(secs[0].entries.map((e) => e.id)).toContain("contrib-remix");
    expect(visibleSettings(ctx()).map((s) => s.id as string)).not.toContain("marketplace");
    expect(visibleSettings(ctx()).map((s) => s.id as string)).not.toContain("contrib");
  });

  test("Open search is on every platform; the launcher rows are the Mac app's", () => {
    const ids = (mac: boolean, launcher?: { available: boolean }) =>
      visibleSettings(ctx({ mac }, { launcher } as Partial<Prefs>)).map((s) => s.id as string);
    expect(ids(true, { available: true })).toContain("search-hotkey");
    expect(ids(false, undefined)).toContain("search-hotkey");
    expect(ids(false, undefined)).not.toContain("launcher-hotkey");
  });

  test("capabilities the server says are missing are not drawn", () => {
    const ids = visibleSettings(ctx({}, { launcher: undefined } as Partial<Prefs>)).map((s) => s.id);
    expect(ids).not.toContain("launcher-hotkey");
  });


  test("the environment rows wait for Fused Workbench, and Unstable has none", () => {
    const ids = (enabled: boolean) =>
      visibleSettings(ctx({}, { canvases: { enabled } } as Partial<Prefs>)).map((s) => s.id);
    expect(ids(false)).toContain("canvases");
    expect(ids(false)).not.toContain("workbench-prod");
    expect(ids(true)).toEqual(expect.arrayContaining(["canvases", "workbench-prod", "workbench-deployments"]));
    // The internal ones exist only for a Fused employee, for search too.
    expect(ids(true)).not.toContain("workbench-unstable");
    const staff = ctx({}, { canvases: { enabled: true }, workbench: { staff: true } } as Partial<Prefs>);
    expect(visibleSettings(staff).map((s) => s.id)).toEqual(
      expect.arrayContaining(["workbench-unstable", "workbench-staging"]),
    );
    const searchable = (c: ReturnType<typeof ctx>) => searchableSettings(c).map((s) => s.id);
    expect(searchable(staff)).toContain("workbench-staging");
    expect(searchable(ctx({}, { canvases: { enabled: true } } as Partial<Prefs>))).not.toContain("workbench-staging");
  });

  test("the default environment appears only with Workbench on and two or more environments on", () => {
    const ids = (enabled: boolean, envs: string[]) =>
      visibleSettings(
        ctx({}, { canvases: { enabled }, workbench: { env: "prod", locked: false, choices: [], enabled: envs } } as Partial<Prefs>),
      ).map((s) => s.id);
    expect(ids(true, ["prod"])).not.toContain("workbench-default");
    expect(ids(false, ["prod", "acme"])).not.toContain("workbench-default");
    expect(ids(true, ["prod", "acme"])).toContain("workbench-default");
    expect(ids(true, ["unstable", "staging", "prod"])).toContain("workbench-default");
    // Drawn right after the environment rows: Fused's, then On-prem's.
    const order = SETTINGS.map((s) => s.id as string);
    expect(order.indexOf("workbench-default")).toBe(order.indexOf("workbench-deployments") + 1);
    const workbench = [
      "canvases", "workbench-hosted", "workbench-prod", "workbench-unstable", "workbench-staging",
      "workbench-deployments", "workbench-default",
    ];
    expect(workbench.map((id) => order.indexOf(id))).toEqual([...workbench.map((id) => order.indexOf(id))].sort((a, b) => a - b));
  });

  test("the default-agent picker appears only with two or more agents on", () => {
    expect(visibleSettings(ctx()).map((s) => s.id)).not.toContain("agent-default");
    const agents = (claude: boolean, copilot: boolean, codex: boolean, gemini = false, opencode = false) =>
      visibleSettings(ctx({}, { agents: { claude, copilot, codex, gemini, opencode, default: "claude" } } as Partial<Prefs>))
        .map((s) => s.id);
    expect(agents(true, true, false)).toContain("agent-default");
    expect(agents(true, false, true)).toContain("agent-default");
    expect(agents(false, true, true)).toContain("agent-default");
    expect(agents(true, true, true)).toContain("agent-default");
    expect(agents(false, false, true)).not.toContain("agent-default");
    // Gemini counts as one of the two (docs/GEMINI_BACKEND.md D17).
    expect(agents(true, false, false, true)).toContain("agent-default");
    expect(agents(false, false, false, true)).not.toContain("agent-default");
    // OpenCode counts too (docs/OPENCODE_BACKEND.md D17).
    expect(agents(true, false, false, false, true)).toContain("agent-default");
    expect(agents(false, false, false, false, true)).not.toContain("agent-default");
    // An older server says nothing of Codex: two of the other two still count.
    const old = ctx({}, { agents: { claude: true, copilot: true, default: "claude" } } as unknown as Partial<Prefs>);
    expect(visibleSettings(old).map((s) => s.id)).toContain("agent-default");
  });

  test("the five agent switches stand in the registry's order", () => {
    const ids = visibleSettings(ctx()).map((s) => s.id as string).filter((id) => /^agent-(claude|copilot|codex|gemini|opencode)$/.test(id));
    expect(ids).toEqual(["agent-claude", "agent-copilot", "agent-codex", "agent-gemini", "agent-opencode"]);
  });

  test("sections come out in first-appearance order", () => {
    const secs = sectionsOf(visibleSettings(ctx()), "general").map((s) => s.section);
    expect(secs).toEqual(["Appearance", "Windows & updates", "Keyboard", "Tools"]);
  });

  test("the Browser row is drawn only where the server says browser tabs can run (D1801)", () => {
    const off = ctx({}, { chromium_windows: { available: false, enabled: false } } as unknown as Partial<Prefs>);
    expect(visibleSettings(off).map((s) => s.id)).not.toContain("browser");
    expect(visibleSettings(ctx()).map((s) => s.id)).not.toContain("browser");
    const on = ctx({}, { chromium_windows: { available: true, enabled: false } } as unknown as Partial<Prefs>);
    expect(visibleSettings(on).map((s) => s.id)).toContain("browser");
  });

  test("Browser on Linux: drawn when native windows are in use; the call rows are Mac rows", () => {
    const linux = ctx({ mac: false }, { browser: { enabled: true, linux: true } } as unknown as Partial<Prefs>);
    const rows = sectionsOf(visibleSettings(linux), "features")[0].entries.map((e) => e.id);
    expect(rows).toEqual(["browser"]);
    const none = ctx({}, { browser: { enabled: false, linux: false } } as unknown as Partial<Prefs>);
    expect(visibleSettings(none).map((s) => s.id)).not.toContain("browser");
  });

  test("Experimental flags: ONE Browser switch for every browser and call feature (D1801); Tasks on the left and its inbox are not switches (D1686)", () => {
    const on = ctx({}, { chromium_windows: { available: true, enabled: true, engine: { state: "ready" } } } as unknown as Partial<Prefs>);
    const secs = sectionsOf(visibleSettings(on), "features");
    expect(secs.map((s) => s.section)).toEqual(["Other"]);
    const drawn = (c: ReturnType<typeof ctx>) => sectionsOf(visibleSettings(c), "features")[0].entries.map((e) => e.id);
    const state = (browser: boolean, engine = "ready", listen = true) =>
      ctx({}, {
        chromium_windows: { available: true, enabled: true, engine: { state: engine } },
        browser: { enabled: browser, listen },
      } as unknown as Partial<Prefs>);
    // Browser off: its row alone.
    expect(drawn(state(false))).toEqual(["browser"]);
    // Browser on: the two ordinary call settings under it, nothing else.
    expect(drawn(state(true))).toEqual(["browser", "browser-listen-voices", "browser-call-lookup-model"]);
    // Without Claude there is no lookup to choose a model for (D1814).
    const noClaude = ctx({}, {
      chromium_windows: { available: true, enabled: true, engine: { state: "ready" } },
      browser: { enabled: true, listen: true },
      browser_call_lookup: { model: "smarter", available: false },
    } as unknown as Partial<Prefs>);
    expect(drawn(noClaude)).toEqual(["browser", "browser-listen-voices"]);
    // …but only where a call can be transcribed (D1810): an older Mac has
    // neither row, nor finds them in search.
    expect(drawn(state(true, "ready", false))).toEqual(["browser"]);
    expect(searchSettings(searchableSettings(state(true, "ready", false)), "voices").map((e) => e.id)).not.toContain("browser-listen-voices");
    // …except "Remember voices" while signatures are kept: it holds the Forget.
    const kept = (browser: boolean, listen: boolean | null) =>
      ctx({}, {
        chromium_windows: { available: true, enabled: true, engine: { state: "ready" } },
        browser: { enabled: browser, listen },
        browser_listen_voices: { enabled: false, stored: true },
      } as unknown as Partial<Prefs>);
    expect(drawn(kept(true, false))).toEqual(["browser", "browser-listen-voices"]);
    expect(drawn(kept(true, null))).toEqual(["browser", "browser-listen-voices"]);
    expect(drawn(kept(false, false))).toEqual(["browser"]);
    // Browser on but no engine on disk: nothing under it.
    expect(drawn(state(true, "missing"))).toEqual(["browser"]);
    // The per-feature switches are gone (D1801).
    const ids = SETTINGS.map((s) => s.id as string);
    for (const gone of ["chromium-windows", "browser-tabs", "browser-learn", "browser-pills", "browser-listen", "browser-calls", "browser-live-pills", "browser-call-answers", "browser-call-lookup-tools", "browser-call-wake", "browser-call-screen", "browser-call-notes"]) {
      expect(ids).not.toContain(gone);
    }
    // Browser off, search finds the switch as a browser and nothing of what it
    // would bring (D1803); on, the two rows under it too.
    const find = (on: boolean, q: string) =>
      searchSettings(searchableSettings(state(on)), q).map((e) => e.id).filter((id) => id.startsWith("browser"));
    for (const q of ["browser", "chromium", "tabs"]) expect(find(false, q)[0]).toBe("browser");
    for (const q of ["pills", "listen", "calls", "voices", "voice signature", "sonnet", "lookup", "transcript", "wake word"]) {
      expect(find(false, q)).toEqual([]);
    }
    expect(find(true, "voices")).toEqual(["browser-listen-voices"]);
    expect(find(true, "sonnet")).toEqual(["browser-call-lookup-model"]);
    // Without a capability its row is simply missing, and so is the group.
    expect(visibleGroups(visibleSettings(ctx())).map((g) => g.id)).not.toContain("features");
    expect(ids).not.toContain("tasks-left");
    expect(ids).not.toContain("tasks-inbox");
  });
});

describe("resolveGroup", () => {
  const groups = visibleGroups(visibleSettings(ctx()));
  test("no tab, the old default and junk all land on General", () => {
    expect(resolveGroup(null, groups)).toBe("general");
    expect(resolveGroup("render", groups)).toBe("general");
    expect(resolveGroup("engines", groups)).toBe("general");
  });
  test("a known tab is kept", () => {
    expect(resolveGroup("indexing", groups)).toBe("indexing");
    expect(resolveGroup("integrations", groups)).toBe("integrations");
  });
  test("the old Accounts, Fused Workbench and Connections tabs read as Integrations", () => {
    for (const tab of ["account", "workbench", "connections"]) expect(resolveGroup(tab, groups)).toBe("integrations");
    expect(legacyTabTarget("workbench")).toBe("canvases");
    expect(legacyTabTarget("connections")).toBe("connections");
    expect(legacyTabTarget("account")).toBeNull();
    expect(legacyTabTarget("indexing")).toBeNull();
  });
  test("a tab with no visible group falls back", () => {
    expect(resolveGroup("indexing", GROUPS.filter((g) => g.id !== "indexing"))).toBe("general");
  });
});

describe("search", () => {
  const all = visibleSettings(ctx());

  test("tokenize lowercases and splits on whitespace", () => {
    expect(tokenize("  Dark   MODE ")).toEqual(["dark", "mode"]);
    expect(tokenize("   ")).toEqual([]);
  });

  test("an empty query finds nothing (the page shows the group instead)", () => {
    expect(searchSettings(all, "")).toEqual([]);
  });

  test("synonyms find the setting and say which word matched", () => {
    const [hit] = searchSettings(all, "tts");
    expect(hit.id).toBe("reader");
    expect(matchedVia(hit, ["tts"])).toEqual(["tts"]);
    // A word the reader can see in the row is not reported as a synonym…
    expect(matchedVia(hit, ["read"])).toEqual([]);
    // …but one from the description is: it sits behind the ⓘ.
    expect(matchedVia(hit, ["aloud"])).toEqual(["aloud"]);
    expect(searchSettings(all, "token").map((h) => h.id)).toEqual(["huggingface"]);

    const dark = searchSettings(all, "dark").map((h) => h.id);
    expect(dark).toContain("appearance");
  });

  test("every word must match", () => {
    // "sync" also matches the page name (Sharing & sync).
    expect(searchSettings(all, "git sync").map((h) => h.id)).toEqual(["git-sync"]);
    expect(searchSettings(all, "git nonsenseword")).toEqual([]);
  });

  test("the Set elsewhere pointer rows are gone", () => {
    const ids = SETTINGS.map((s) => s.id as string);
    for (const gone of ["claude-model", "engines", "agent-signin"]) expect(ids).not.toContain(gone);
    expect(SETTINGS.some((s) => s.section === "Set elsewhere")).toBe(false);
  });

  test("the Claude Code group shows only its not-installed row without ~/.claude", () => {
    const ids = (claudeConfig: boolean) =>
      visibleSettings(ctx({ claudeConfig }))
        .filter((e) => e.group === "claude-cli")
        .map((e) => e.id as string);
    expect(ids(false)).toEqual(["claude-cli-missing"]);
    expect(ids(true)).toEqual([]);
  });

  test("Gemini is findable by its own words and Google's", () => {
    for (const q of ["gemini", "google"]) {
      expect(searchSettings(all, q).map((h) => h.id)).toContain("agent-gemini");
    }
    expect(searchSettings(all, "gemini sign").map((h) => h.id)).toEqual(["agent-gemini"]);
  });

  test("OpenCode is findable by its own words and by 'local model'", () => {
    for (const q of ["opencode", "local model"]) {
      expect(searchSettings(all, q).map((h) => h.id)).toContain("agent-opencode");
    }
    expect(searchSettings(all, "opencode sign").map((h) => h.id)).toEqual(["agent-opencode"]);
  });

  test("Codex is findable by its own words and its account's", () => {
    for (const q of ["codex", "openai", "chatgpt"]) {
      expect(searchSettings(all, q).map((h) => h.id)).toContain("agent-codex");
    }
    expect(searchSettings(all, "codex sign").map((h) => h.id)).toEqual(["agent-codex"]);
  });

  test("results keep page order", () => {
    const ids = searchSettings(all, "sign").map((h) => h.id);
    const order = SETTINGS.map((s) => s.id as string);
    expect([...ids].sort((a, b) => order.indexOf(a) - order.indexOf(b))).toEqual(ids);
  });

  test("the label is split around the first word it contains", () => {
    expect(splitLabel("Low-impact indexing", ["index"])).toEqual({ pre: "Low-impact ", hit: "index", post: "ing" });
    expect(splitLabel("Reader", ["tts"])).toEqual({ pre: "Reader", hit: "", post: "" });
  });
});

describe("device capability gates", () => {
  const byId = (id: string) => SETTINGS.find((s) => s.id === id)!;

  test("a tagged row reports the server's reason, an untagged or present one null", () => {
    const missing = ctx({}, { unavailable: { index: "Needs pip install 'fused-render[index]'" } });
    expect(unavailableReason(byId("indexing"), missing)).toBe("Needs pip install 'fused-render[index]'");
    expect(unavailableReason(byId("huggingface"), missing)).toBeNull();
    expect(unavailableReason(byId("appearance"), missing)).toBeNull();
    expect(unavailableReason(byId("indexing"), ctx())).toBeNull();
    expect(unavailableReason(byId("indexing"), null)).toBeNull();
  });

  test("every capability row carries the right tag", () => {
    const tags: Record<DeviceFeature, string[]> = {
      index: ["indexing", "ranked-search", "low-impact", "skipped-folders", "rebuild-index", "index-query"],
      hf: ["huggingface"],
      fused: ["workbench-hosted", "workbench-prod", "workbench-deployments", "workbench-unstable", "workbench-staging", "workbench-default", "canvases", "share-sheet"],
      update: ["auto-update"],
      native_windows: ["native-windows"],
      terminal: ["notify-terminal"],
    };
    for (const [need, ids] of Object.entries(tags) as [DeviceFeature, string[]][]) for (const id of ids) expect(byId(id).needs).toBe(need);
  });

  test("native-windows is shown, not hidden, when this process has no windows", () => {
    const c = ctx({}, { native_windows: { available: false, enabled: true } });
    expect(visibleSettings(c).some((e) => e.id === "native-windows")).toBe(true);
  });

  test("a disabled row stays findable by search", () => {
    const c = ctx({}, { unavailable: { index: "x" } });
    expect(searchSettings(visibleSettings(c), "index").some((e) => e.id === "indexing")).toBe(true);
  });
});
