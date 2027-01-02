// AppModelsTab: the change-mode chooser on the app page. Same harness as
// AppModelGate.test.tsx (react-test-renderer + a stubbed fetch, never mock.module).
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { AppModelOverview, AppModelRow } from "@platform/lib/api";
import { AppModelsTab } from "./AppModelsTab";
import { hasUnsavedPicks } from "./appModelGateLogic";

const DEFAULT = "black-forest-labs/FLUX.2-klein-4B";
const row = (over: Partial<AppModelRow> = {}): AppModelRow => ({
  capability: "text-to-image", verb: "image", label: "FLUX.2 klein 4B", model: DEFAULT,
  use: "Image generation", provider: "local", sizeGb: 7.8, downloaded: true, choice: DEFAULT,
  candidates: [{ id: "other/small-img", label: "Small image", sizeGb: 3.4 }], jobId: null, ...over,
});
const overview = (rows: AppModelRow[], over: Partial<AppModelOverview> = {}): AppModelOverview => ({
  declares: true, accepted: true, appName: "Poster Maker", appDir: "/apps/poster", hash: "h", rows, ...over,
});

type Call = { method: string; url: string; body: any };
let calls: Call[];
let ov: AppModelOverview;
const realFetch = globalThis.fetch;

beforeEach(() => {
  calls = [];
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = String(input);
    calls.push({ method: (init.method || "GET").toUpperCase(), url, body: init.body ? JSON.parse(init.body) : null });
    const ok = (d: unknown) => new Response(JSON.stringify(d), { status: 200, headers: { "content-type": "application/json" } });
    if (url.includes("/api/app-models/overview")) return ok(ov);
    if (url.includes("/api/app-models/accept")) return ok({ ok: true, hash: "h" });
    if (url.includes("/api/ai/runtime/download")) return ok({ jobId: "j", model: "m", state: "running" });
    return ok({});
  }) as typeof fetch;
});
const mounted: ReactTestRenderer[] = [];
afterEach(() => {
  for (const r of mounted.splice(0)) act(() => { r.unmount(); });
  globalThis.fetch = realFetch;
});
const flush = async () => { for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
async function mount(): Promise<ReactTestRenderer> {
  let r!: ReactTestRenderer;
  await act(async () => { r = create(<AppModelsTab dir="/apps/poster" pollMs={20} />); });
  mounted.push(r);
  await flush();
  return r;
}
const text = (r: ReactTestRenderer) =>
  r.root.findAll(() => true).filter((n) => typeof n.type === "string")
    .flatMap((n) => n.children.filter((c) => typeof c === "string") as string[]).join("|");
const button = (r: ReactTestRenderer, label: string) =>
  r.root.findAll((n) => n.type === "button" && n.children.join("").includes(label))[0];
const press = async (r: ReactTestRenderer, label: string) => {
  await act(async () => { await button(r, label).props.onClick(); });
  await flush();
};
const accepts = () => calls.filter((c) => c.url.includes("/api/app-models/accept"));

describe("Models tab", () => {
  test("shows the default row and no Open / Not now buttons; Save starts disabled", async () => {
    ov = overview([row()]);
    const r = await mount();
    expect(text(r)).toContain("Default: FLUX.2 klein 4B");
    expect(button(r, "Not now")).toBeUndefined();
    expect(button(r, "Open")).toBeUndefined();
    expect(button(r, "Save").props.disabled).toBe(true);
  });

  test("picking a downloaded model then Save sends that substitution", async () => {
    ov = overview([row()]);
    const r = await mount();
    await press(r, "Change");
    const select = r.root.findByType("select");
    await act(async () => { select.props.onChange({ target: { value: "other/small-img" } }); });
    expect(button(r, "Save").props.disabled).toBe(false);
    await press(r, "Save");
    expect(accepts()[0].body).toEqual({ path: "/apps/poster", substitutions: { "text-to-image": "other/small-img" } });
  });

  test("picking the author default again saves an empty substitutions map", async () => {
    ov = overview([row({ choice: "other/small-img" })]);
    const r = await mount();
    expect(text(r)).toContain("Your pick (default: FLUX.2 klein 4B)");
    await press(r, "Change");
    await act(async () => { r.root.findByType("select").props.onChange({ target: { value: DEFAULT } }); });
    await press(r, "Save");
    expect(accepts()[0].body.substitutions).toEqual({});
  });

  test("an undownloaded default offers Download, which names its capability", async () => {
    ov = overview([row({ downloaded: false })]);
    const r = await mount();
    await press(r, "Download");
    const d = calls.find((c) => c.url.includes("/api/ai/runtime/download"))!;
    expect(d.body).toMatchObject({ model: DEFAULT, capability: "text-to-image" });
  });

  test("hasUnsavedPicks compares against each row's saved choice", () => {
    const rows = [row({ choice: "other/small-img" })];
    expect(hasUnsavedPicks(rows, { "text-to-image": "other/small-img" })).toBe(false);
    expect(hasUnsavedPicks(rows, { "text-to-image": DEFAULT })).toBe(true);
  });
});
