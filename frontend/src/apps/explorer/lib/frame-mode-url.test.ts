// A tab's URL says what it shows (SPEC §56 WS-25; D1551): a mode switch in a
// tab frame drops the `view` the mode left, and a settled view drops a
// `_mode` it does not offer and a `view` its mode reads none of.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { flushedBeforeSwitch, isAppPath, modeSwitchQuery, settledModeQuery, VIEW_PARAM_MODES } from "./frame-mode-url";

// THE LIST CANNOT DRIFT: every template that reads or writes `view` — by
// `fused.params` or log_studio's `setParams({ view })` — is in it, and
// nothing else is.
describe("VIEW_PARAM_MODES", () => {
  const root = join(import.meta.dir, "../../../../../fused_render/templates");
  const reads = /params\.(get|set|has|delete|getAll)\(\s*["']view["']|setParams\(\{[^}]*\bview\s*:/;
  const readers = readdirSync(root)
    .filter((d) => statSync(join(root, d)).isDirectory())
    .filter((d) =>
      readdirSync(join(root, d))
        .filter((f) => /\.(html|js)$/.test(f))
        .some((f) => reads.test(readFileSync(join(root, d, f), "utf8"))),
    )
    .sort();
  test("is exactly the templates that read `view`", () => {
    expect(readers.length).toBeGreaterThan(0);
    expect([...VIEW_PARAM_MODES].sort()).toEqual(readers);
  });
});

describe("isAppPath (the pages that render themselves, registry `_render`)", () => {
  test("`.html` / `.htm`, any case, query and hash ignored", () => {
    expect(isAppPath("/explorer/view/Users/me/app/index.html")).toBe(true);
    expect(isAppPath("/explorer/view/Users/me/app/INDEX.HTM?view=x#y")).toBe(true);
    expect(isAppPath("/explorer/view/Users/me/notes.md")).toBe(false);
    expect(isAppPath("/explorer/view/Users/me/page.html.md")).toBe(false);
    expect(isAppPath("/explorer/view/Users/me/dir?x=a.html")).toBe(false);
  });
});

describe("modeSwitchQuery", () => {
  test("off a tab frame it is main's switch, param for param", () => {
    expect(modeSwitchQuery("?_mode=reader&view=markdown&sort=a", "code", "markdown", false, false)).toBe("_mode=code&view=markdown&sort=a");
    expect(modeSwitchQuery("?_mode=code", "markdown", "markdown", false, false)).toBe("");
  });
  test("in a tab frame `view` goes on a switch to a mode that reads none", () => {
    expect(modeSwitchQuery("?_mode=reader&view=markdown&sort=a", "code", "markdown", true, false)).toBe("_mode=code&sort=a");
    expect(modeSwitchQuery("?_mode=reader&view=duckdb", "git", "table", true, false)).toBe("_mode=git");
    // To the default: a bare URL, no `view` left behind.
    expect(modeSwitchQuery("?_mode=reader&view=markdown", "markdown", "markdown", true, false)).toBe("");
    // Kept into a mode that reads one (Reader writes its own over a stray).
    expect(modeSwitchQuery("?_mode=structure&view=layout", "log_studio", "code", true, false)).toBe("_mode=log_studio&view=layout");
  });
  test("an app's own `view` stays across app ⇄ Code ⇄ Git (D1574)", () => {
    expect(modeSwitchQuery("?view=calendar", "code", "_render", true, true)).toBe("view=calendar&_mode=code");
    expect(modeSwitchQuery("?_mode=code&view=calendar", "_render", "_render", true, true)).toBe("view=calendar");
    expect(modeSwitchQuery("?_mode=code&view=calendar", "git", "_render", true, true)).toBe("_mode=git&view=calendar");
  });
  test("…and never crosses into Reader / Annotate, nor back: app → Reader → app leaks nothing", () => {
    // Into Reader: the app's `view=calendar` is no Reader view.
    expect(modeSwitchQuery("?view=calendar&date=1", "reader", "_render", true, true)).toBe("date=1&_mode=reader");
    // Reader wrote its own `view` (its fallback picks `_render`); back to the app it goes.
    expect(modeSwitchQuery("?date=1&_mode=reader&view=_render", "_render", "_render", true, true)).toBe("date=1");
    expect(modeSwitchQuery("?_mode=annotate&view=code", "code", "_render", true, true)).toBe("_mode=code");
    // Reader ⇄ Annotate both read one: kept, as D1551.
    expect(modeSwitchQuery("?_mode=reader&view=code", "annotate", "_render", true, true)).toBe("_mode=annotate&view=code");
  });
  test("an app page whose default is another mode (a canvas widget node): the same rule, from any mode", () => {
    expect(modeSwitchQuery("?_mode=_render&view=x", "code", "canvas_widget", true, true)).toBe("_mode=code&view=x");
    expect(modeSwitchQuery("?_mode=_render&view=x", "reader", "canvas_widget", true, true)).toBe("_mode=reader");
    // From the widget default or via Code, never path-dependent (Bugbot, CodeRabbit on #2654).
    expect(modeSwitchQuery("?view=x", "code", "canvas_widget", true, true)).toBe("view=x&_mode=code");
    expect(modeSwitchQuery("?_mode=code&view=x", "git", "canvas_widget", true, true)).toBe("_mode=git&view=x");
    expect(modeSwitchQuery("?_mode=code&view=x", "reader", "canvas_widget", true, true)).toBe("_mode=reader");
  });
});

describe("settledModeQuery", () => {
  const file = { inTab: true, settled: true, known: ["markdown", "code", "reader", "git"], active: "markdown", appPage: false };
  test("an unknown `_mode` goes once settled", () => {
    expect(settledModeQuery("?_mode=bogus&sort=a", file)).toBe("sort=a");
    expect(settledModeQuery("?_mode=bogus", { inTab: true, settled: true, known: ["_listing"], active: "_listing", appPage: false })).toBe("");
  });
  test("Git once its gate said no (not in `known`)", () => {
    expect(settledModeQuery("?_mode=git", { inTab: true, settled: true, known: ["markdown", "code"], active: "markdown", appPage: false })).toBe("");
    expect(settledModeQuery("?_mode=git", { inTab: true, settled: true, known: ["_listing"], active: "_listing", appPage: false })).toBe("");
  });
  test("never outside a tab frame: main keeps an unknown `_mode`", () => {
    expect(settledModeQuery("?_mode=bogus&view=markdown", { ...file, inTab: false })).toBeNull();
  });
  test("never while anything is still asked", () => {
    expect(settledModeQuery("?_mode=git&view=markdown", { ...file, known: ["markdown"], settled: false })).toBeNull();
  });
  test("an offered `_mode` stays, read decoded; other params byte for byte", () => {
    expect(settledModeQuery("?_mode=%63ode&q=a%20b", { ...file, active: "code" })).toBeNull();
    expect(settledModeQuery("?_mode=git", { ...file, active: "git" })).toBeNull();
  });
  test("a `view` stays only under a mode that reads it", () => {
    expect(settledModeQuery("?view=markdown", file)).toBe("");
    expect(settledModeQuery("?_mode=git&view=markdown", { ...file, active: "git" })).toBe("_mode=git");
    expect(settledModeQuery("?_mode=reader&view=markdown", { ...file, active: "reader" })).toBeNull();
    expect(settledModeQuery("?_mode=annotate&view=code", { ...file, known: ["annotate"], active: "annotate" })).toBeNull();
    expect(settledModeQuery("?view=metadata", { ...file, known: ["structure"], active: "structure" })).toBeNull();
    expect(settledModeQuery("?_mode=log_studio&view=patterns", { ...file, known: ["log_studio"], active: "log_studio" })).toBeNull();
    // A stale `_mode` and a stray `view` in one step.
    expect(settledModeQuery("?_mode=git&view=markdown&x=1", { ...file, known: ["markdown"] })).toBe("x=1");
  });
  test("an app's own `view` stays in every mode (its `fused.params` state)", () => {
    const app = { inTab: true, settled: true, known: ["_render", "code", "git"], active: "_render", appPage: true };
    expect(settledModeQuery("?view=calendar", app)).toBeNull();
    expect(settledModeQuery("?view=open&date=2026-12-04", app)).toBeNull();
    expect(settledModeQuery("?_mode=code&view=calendar", { ...app, active: "code" })).toBeNull();
    // Its unknown `_mode` still goes; the app's `view` stays.
    expect(settledModeQuery("?_mode=bogus&view=calendar", app)).toBe("view=calendar");
    // An app's page whose default is another mode (a canvas widget node).
    const widget = { ...app, known: ["canvas_widget", "_render", "code"], active: "canvas_widget" };
    expect(settledModeQuery("?view=x", widget)).toBeNull();
  });
});

// A switch the host asks of a tab (another tab picked a mode onto its page)
// goes through the tab's own switch: its editor is flushed first, and a flush
// that cannot make the buffer safe ABORTS it — the tab keeps its mode and
// nothing is lost.
describe("flushedBeforeSwitch", () => {
  test("no editor up: the switch goes", async () => {
    expect(await flushedBeforeSwitch(undefined)).toBe(true);
  });
  test("a flush that saved: the switch goes", async () => {
    expect(await flushedBeforeSwitch(async () => ({ ok: true }))).toBe(true);
  });
  test("a flush that failed, threw, or hung: the switch is aborted", async () => {
    expect(await flushedBeforeSwitch(async () => ({ ok: false }))).toBe(false);
    expect(await flushedBeforeSwitch(async () => Promise.reject(new Error("conflict")))).toBe(false);
    expect(await flushedBeforeSwitch(() => new Promise(() => {}), 5)).toBe(false);
  });
});
