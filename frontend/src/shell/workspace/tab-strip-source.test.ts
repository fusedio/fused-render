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
  test("icon + name, 320px at most, an equal share when the bar is full; not a size container", () => {
    const tab = rule(".ws-strip > .ws-tab");
    // An equal share of the bar, never more than its own name: the widest
    // give way first.
    expect(tab).toContain("flex: 1 1 0;");
    expect(tab).toContain("min-width: 28px;");
    expect(tab).toContain("max-width: max-content;");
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
    expect(pinned).toContain("min-width: 32px;");
    // After the shown tab's floor, so a pinned shown tab keeps 32px.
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
    expect(STRIP).toContain("style={held?.has(t.id) ? { maxWidth: held.get(t.id) } : liftStyle(t)}");
  });
});

describe("Home is the strip's first tab, fixed", () => {
  test("the host draws every tab, tab 0 as Home", () => {
    expect(HOST).not.toContain("st.order.slice(1)");
    expect(HOST).toContain("const stripNow = st.order.map((id, i) => {");
    expect(HOST).toContain('label: i === 0 ? "Home" : labelOf(t, entryApp?.name),');
    // A desk app's entry page wears the app until its frame says its own (D1595).
    expect(HOST).toContain("const entryApp = i === 0 ? null : loadingEntryApp(t);");
    expect(HOST).toContain("icon: tabIconOf(kind, t.icon ?? entryApp?.iconUrl ?? null),");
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

describe("a tab is dragged along its own group (WS-59)", () => {
  test("a press is a click until it travels; the release of a drag is no click", () => {
    expect(STRIP).toContain("const step = pressMove(d, e);");
    expect(STRIP).toContain('if (step === "ignore" || step === "wait") return;');
    const click = STRIP.slice(STRIP.indexOf("onClick={() => {"));
    expect(click.indexOf("if (dragged.current) {")).toBeLessThan(click.indexOf("onSelect(t.id);"));
  });
  test("Home is never lifted, the × never starts a drag, a drag holds no width", () => {
    expect(STRIP).toContain("if (!onReorder || t.home || e.button !== 0");
    expect(STRIP).toContain('if ((e.target as Element).closest?.(".ws-tab-close")) return;');
    expect(STRIP).toContain("const group = tabs.filter((x) => !x.home && x.pinned === me.pinned)");
  });
  test("the others slide only while a drag is on; the dragged tab rides above, opaque", () => {
    expect(rule(".ws-strip.is-dragging > .ws-tab:not(.is-dragged)")).toContain("transform 150ms");
    expect(rule(".ws-strip > .ws-tab.is-dragged")).toContain("z-index: 2;");
    expect(rule(".ws-strip > .ws-tab.is-dragged:not(.is-active)")).toContain("var(--ws-strip-bg);");
  });
  test("a press ends however it ends, and leaves nothing lifted", () => {
    // endDrag drops the drawn lift first, whatever the press was.
    const end = STRIP.slice(STRIP.indexOf("const endDrag = (commit: boolean) => {"));
    expect(end.indexOf("setLift(null);")).toBeLessThan(end.indexOf("if (!d || !d.moved) return;"));
    // The pressed tab's own element holds the pointer from the press on.
    const down = STRIP.slice(STRIP.indexOf("const onTabPointerDown"), STRIP.indexOf("const onTabPointerMove"));
    expect(down).toContain("e.currentTarget.setPointerCapture(e.pointerId);");
    // A tab gone mid-drag ends it, and so does its group changing under it.
    expect(STRIP).toContain("if (!me) {\n      endDrag(false);");
    expect(STRIP).toContain("group.some((id, i) => id !== d.group[i])) endDrag(false);");
    // A × close's held widths let go before the drag measures.
    const lift = STRIP.slice(STRIP.indexOf('if (step === "lift") {'));
    expect(lift.indexOf("flushSync(() => setHold(null))")).toBeLessThan(lift.indexOf("getBoundingClientRect()"));
    // No native image or text drag can cancel it.
    expect(STRIP).toContain("draggable={false}");
    expect(STRIP).toContain("onDragStart={(e) => e.preventDefault()}");
    // Drawn and slotted by one rule (`dragPlace`), within the strip shown;
    // the dragged tab follows the pointer from the move itself, not a render.
    expect(STRIP).toContain("const place = dragPlace(d.boxes, d.from, dx, d.limit);");
    expect(STRIP).toContain("follow(d.id, d.dx);");
    expect(STRIP).toContain("if (!lift || t.id === lift.id) return undefined;");
    // Released where the tab never heard it, the drag still drops.
    expect(STRIP).toContain('if (step === "end") {\n      endDrag(true);');
  });
  test("the drop is the host's, clamped there, a replace of the URL", () => {
    expect(HOST).toContain("const dest = clampReorder(st.order.length, pinnedCount(), from, to);");
    const reorder = HOST.slice(HOST.indexOf("const reorder = (id: string, to: number) => {"));
    expect(reorder.slice(0, reorder.indexOf("};"))).toContain("replaceMirror();");
    expect(reorder.slice(0, reorder.indexOf("};"))).not.toContain("pushMirror");
  });
});

describe("pins: one per page (WS-58)", () => {
  test("a page already pinned in another mode is not pinned twice", () => {
    expect(HOST).toContain("if (on && pinnedElsewhere(id, t.url)) return;");
  });
  test("a reopen shows a standing pin before the cap turns it into an own tab", () => {
    const at = HOST.indexOf("let plan = planReopen(urls, pinnedCount(), entry);");
    expect(at).toBeGreaterThan(-1);
    expect(HOST.indexOf('plan.kind !== "activate" && entry.pinned && pinnedCount() - 1 >= MAX_SHARED_PINS', at)).toBeGreaterThan(at);
  });
  test("a reorder names each pin by its stored spelling", () => {
    expect(HOST).toContain("pinSpellingsOf(url)[0] ?? pinSpelling(list, url)");
  });
});
