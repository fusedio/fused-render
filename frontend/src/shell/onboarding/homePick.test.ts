// The Home step's rules (homePick.ts): which row starts selected, what
// Continue writes, and what answering the question does to Home. All pure:
// a saved Home in, a pick or a layout out.
import { describe, expect, it } from "bun:test";

import { defaultLayout, matchPreset, presetLayout, PRESETS, swapSource, type PresetId } from "@shell/home/layout";

import { homeForAnswer, homeToWrite, preselectHome, readSaved, TRACK_HOMES, type SavedHome } from "./homePick";

const none: SavedHome = { exists: false, layout: defaultLayout() };
const saved = (id: PresetId): SavedHome => ({ exists: true, layout: presetLayout(id) });
const custom = (): SavedHome => {
  const l = presetLayout("builder");
  const bots = l.widgets.find((w) => w.source === "bots")!;
  return { exists: true, layout: swapSource(l, bots.id, "recents") };
};

describe("the three layouts", () => {
  it("are Home presets, Quiet to Full, the two new Workbench ones behind the Canvases switch", () => {
    expect(TRACK_HOMES.local.map((h) => [h.tier, h.preset])).toEqual([
      ["Quiet", "focus"],
      ["Balanced", "builder"],
      ["Full", "studio"],
    ]);
    expect(TRACK_HOMES.workbench.map((h) => [h.tier, h.preset])).toEqual([
      ["Quiet", "canvasfocus"],
      ["Balanced", "canvasmid"],
      ["Full", "canvas"],
    ]);
    for (const h of TRACK_HOMES.workbench) expect(PRESETS.find((p) => p.id === h.preset)!.canvases).toBe(true);
    for (const h of TRACK_HOMES.local) expect(PRESETS.find((p) => p.id === h.preset)!.canvases).toBeUndefined();
  });
});

describe("preselectHome", () => {
  it("selects the saved Home's row when it is one of the track's three", () => {
    expect(preselectHome("local", saved("focus"))).toBe("focus");
    expect(preselectHome("local", saved("studio"))).toBe("studio");
    expect(preselectHome("workbench", saved("canvas"))).toBe("canvas");
    expect(preselectHome("workbench", saved("canvasfocus"))).toBe("canvasfocus");
  });
  it("selects Balanced for the untouched default, stored or not", () => {
    expect(preselectHome("local", none)).toBe("builder");
    expect(preselectHome("workbench", none)).toBe("canvasmid");
    expect(preselectHome("workbench", saved("builder"))).toBe("canvasmid");
    expect(preselectHome("local", readSaved({ exists: false, layout: null }))).toBe("builder");
  });
  it("selects Keep for a Home customized into none of the three", () => {
    expect(preselectHome("local", custom())).toBe("keep");
    expect(preselectHome("local", saved("mission"))).toBe("keep");
    expect(preselectHome("local", saved("canvasmid"))).toBe("keep");
    expect(preselectHome("workbench", saved("focus"))).toBe("keep");
    expect(preselectHome("workbench", { exists: true, layout: { ...defaultLayout(), widgets: [] } })).toBe("keep");
  });
  it("selects Balanced when the saved Home could not be read", () => {
    expect(preselectHome("local", null)).toBe("builder");
    expect(preselectHome("workbench", null)).toBe("canvasmid");
  });
});

describe("homeToWrite", () => {
  it("writes the picked preset", () => {
    const l = homeToWrite("local", "studio", none)!;
    expect(matchPreset(l)).toBe("studio");
    expect(matchPreset(homeToWrite("workbench", "canvasmid", saved("builder"))!)).toBe("canvasmid");
    expect(matchPreset(homeToWrite("local", "builder", custom())!)).toBe("builder");
  });
  it("writes nothing for Keep or for the layout Home already has", () => {
    expect(homeToWrite("local", "keep", custom())).toBeNull();
    expect(homeToWrite("local", "builder", none)).toBeNull(); // the default is Builder: no file needed
    expect(homeToWrite("workbench", "canvas", saved("canvas"))).toBeNull();
  });
  it("with the saved Home unknown, writes only a row the user moved to", () => {
    expect(homeToWrite("local", "builder", null)).toBeNull();
    expect(matchPreset(homeToWrite("local", "focus", null)!)).toBe("focus");
  });
});

describe("homeForAnswer", () => {
  it("Yes turns an untouched default into Workbench Balanced", () => {
    expect(matchPreset(homeForAnswer("workbench", null, none)!)).toBe("canvasmid");
    expect(matchPreset(homeForAnswer("workbench", "local", saved("builder"))!)).toBe("canvasmid");
  });
  it("Yes never touches a Home someone chose", () => {
    expect(homeForAnswer("workbench", null, saved("focus"))).toBeNull();
    expect(homeForAnswer("workbench", null, custom())).toBeNull();
    expect(homeForAnswer("workbench", "workbench", saved("canvasmid"))).toBeNull();
  });
  it("No after a Yes puts back the default only while Home is exactly what the Yes wrote", () => {
    const wrote = homeForAnswer("workbench", null, none)!;
    const back = homeForAnswer("local", "workbench", { exists: true, layout: wrote });
    expect(back).toEqual(defaultLayout());
    // Picked on the Home step (fresh ids), or edited since: left alone.
    expect(homeForAnswer("local", "workbench", saved("canvasmid"))).toBeNull();
    const tasks = wrote.widgets.find((w) => w.source === "tasks")!;
    const edited = { ...wrote, widgets: wrote.widgets.map((w) => (w.id === tasks.id ? { ...w, show: "open" as const } : w)) };
    expect(homeForAnswer("local", "workbench", { exists: true, layout: edited })).toBeNull();
  });
  it("No writes nothing otherwise", () => {
    const wrote = homeForAnswer("workbench", null, none)!;
    expect(homeForAnswer("local", "local", { exists: true, layout: wrote })).toBeNull(); // no Yes before it
    expect(homeForAnswer("local", null, none)).toBeNull();
    expect(homeForAnswer("local", "workbench", none)).toBeNull();
  });
});
