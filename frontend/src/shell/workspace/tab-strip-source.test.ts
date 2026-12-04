// THE STRIP IS CHROME'S TAB BAR (owner, 2026-12-04): guards read off the
// sources — the repo has no DOM test library. The pure parts (what a tab
// shows at its width, the tab search's filter) are tested in
// workspace-lib.test.ts.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const STRIP = readFileSync(join(import.meta.dir, "TabStrip.tsx"), "utf8");
const SEARCH = readFileSync(join(import.meta.dir, "TabSearch.tsx"), "utf8");
const HOST = readFileSync(join(import.meta.dir, "WorkspaceHost.tsx"), "utf8");
const CSS = readFileSync(join(import.meta.dir, "../../styles/workspace.css"), "utf8");

/** The body of the first rule whose selector list is exactly `sel`. */
function rule(sel: string): string {
  const at = CSS.indexOf("\n" + sel + " {");
  expect(at).toBeGreaterThan(-1);
  return CSS.slice(at, CSS.indexOf("}", at));
}

describe("the strip never scrolls", () => {
  test("no arrows, no fades, no wheel, no scrolling a tab into view", () => {
    for (const gone of ["ws-strip-arrow", "data-more-left", "onWheel", "scrollLeft", "scrollBy", "is-over", "reveal("])
      expect(STRIP).not.toContain(gone);
    expect(CSS).not.toContain("ws-strip-arrow");
    expect(CSS).not.toContain("data-more-");
    expect(CSS).not.toContain("ws-strip-wrap");
  });
  test("the strip clips; the + is beside it, not in it", () => {
    const strip = rule(".ws-strip");
    expect(strip).toContain("overflow: clip;");
    expect(strip).not.toContain("overflow-x: auto");
    expect(STRIP.indexOf("{plus}")).toBeGreaterThan(STRIP.lastIndexOf('role="tablist"'));
  });
});

describe("a tab fits its name and shrinks when the bar is full", () => {
  test("icon + name, 320px at most; every tab one width once the bar is full; not a size container", () => {
    const tab = rule(".ws-strip > .ws-tab");
    // With room: its own name's width, never shrunk.
    expect(tab).toContain("flex: 0 0 auto;");
    expect(tab).toContain("min-width: 28px;");
    // Full: the strip takes the bar's room and the tabs divide it equally.
    expect(rule(".ws-strip.is-full")).toContain("flex: 1 1 auto;");
    expect(rule(".ws-strip.is-full > .ws-tab:not(.is-pinned)")).toContain("flex: 1 1 0;");
    // …and no share is ever wider than the 320px a tab may be.
    expect(rule(".ws-strip.is-full > .ws-tab:not(.is-pinned)")).toContain("max-width: 320px;");
    expect(STRIP).toContain('className={"ws-strip" + (full ? " is-full" : "")}');
    // 320px at most: the label's cap (320 less icon, gap, padding, border).
    expect(rule(".ws-tab-label")).toContain("max-width: 278px;");
    // A size container's width cannot follow its label.
    expect(CSS).not.toContain("@container");
    expect(tab).not.toContain("container:");
    expect(rule(".ws-tab-label")).toContain("flex: 0 1 auto;");
    expect(rule(".ws-strip > .ws-tab.is-active")).toContain("min-width: 56px;");
  });
  test("pinned tabs (Home among them) never shrink", () => {
    const pinned = rule(".ws-strip > .ws-tab.is-pinned");
    expect(pinned).toContain("flex: 0 0 auto;");
    expect(pinned).toContain("min-width: 36px;");
    // After the shown tab's floor, so a pinned shown tab keeps 36px.
    expect(CSS.indexOf("\n.ws-strip > .ws-tab.is-pinned {")).toBeGreaterThan(CSS.indexOf("\n.ws-strip > .ws-tab.is-active {\n  min-width"));
  });
  test("the × shows under the pointer only, over the name's end, no seat", () => {
    const x = rule(".ws-tab-close");
    expect(x).toContain("position: absolute;");
    expect(x).toContain("visibility: hidden;");
    expect(CSS).toContain(".ws-tab:hover .ws-tab-close,\n.ws-tab:focus-visible .ws-tab-close {\n  visibility: visible;");
  });
  test("a tab down to its icon hides its label without giving up its width", () => {
    // `visibility`, not `display`: the label still sizes the tab, so the mark
    // cannot latch once the room returns.
    expect(rule(".ws-tab[data-icon-only] > .ws-tab-label")).toContain("visibility: hidden;");
    expect(STRIP).toContain('el.toggleAttribute("data-icon-only", fit?.iconOnly === true);');
    // Moved, not re-flowed: a margin would change the tab's own max-content.
    const icon = rule(".ws-tab[data-icon-only]:not(.is-active):not(.is-pinned) > .ws-tab-icon");
    expect(icon).toContain("position: relative;");
    expect(icon).not.toContain("margin");
  });
  test("Chrome's cutoff: a narrow inactive tab shows no ×, the shown one keeps it", () => {
    expect(rule(".ws-tab[data-tight]:not(.is-active) > .ws-tab-close")).toContain("display: none;");
    expect(STRIP).toContain('el.toggleAttribute("data-tight", fit?.tight === true);');
  });
  test("a × close holds each tab at its own width until the pointer leaves the bar", () => {
    expect(STRIP).toContain('<div className="ws-strip-bar" onPointerLeave={() => setHold(null)}>');
    expect(STRIP).toContain("style={held?.has(t.id) ? { maxWidth: held.get(t.id) } : undefined}");
  });
});

describe("Home is the strip's first tab, fixed", () => {
  test("the host draws every tab, tab 0 as Home", () => {
    expect(HOST).not.toContain("st.order.slice(1)");
    expect(HOST).toContain("const stripNow = st.order.map((id, i) => {");
    expect(HOST).toContain('label: i === 0 ? "Home" : labelOf(t),');
    expect(HOST).toContain("home: i === 0,");
  });
  test("no ×, no menu, no Delete on Home", () => {
    expect(STRIP).toContain("{t.closable && !t.home && (");
    expect(STRIP).toContain("if (!t.home) setMenu({ tab: t, x: e.clientX, y: e.clientY });");
    const del = STRIP.slice(STRIP.indexOf('if (e.key === "Delete"'));
    expect(del.indexOf("if (t.home) return;")).toBeLessThan(del.indexOf("onClose(t.id)"));
  });
});

describe("the chevron is the bar's first thing: Chrome's tab search", () => {
  test("left of every tab, the +'s look", () => {
    const bar = STRIP.slice(STRIP.indexOf('<div className="ws-strip-bar"'));
    expect(bar.indexOf("<TabSearch")).toBeLessThan(bar.indexOf('role="tablist"'));
    expect(SEARCH).toContain('aria-label="Search tabs"');
    expect(CSS).toContain(".ws-strip-search,\n.ws-strip-new {");
    expect(CSS).toContain(".ws-strip-search.is-open,\n.ws-strip-new.is-open {");
  });
  test("its rows close by the strip's path; a row's × never also shows the tab", () => {
    expect(STRIP).toContain("<TabSearch tabs={tabs} onSelect={onSelect} onClose={onClose}");
    const x = SEARCH.slice(SEARCH.indexOf('className="ws-tabsearch-close"'));
    expect(x.indexOf("e.stopPropagation();")).toBeLessThan(x.indexOf("onClose(t.id);"));
    // A row's × only where the strip draws one: not Home's, not a pinned tab's.
    expect(SEARCH).toContain("{t.closable && !t.home && (");
    expect(SEARCH).toContain("No tabs match");
  });
});
