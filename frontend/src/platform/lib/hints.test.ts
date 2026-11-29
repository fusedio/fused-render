// The instant tooltip's two hard parts, driven directly: WHICH element a point
// resolves to, and WHERE the panel lands.
//
// Both were shipped wrong once. The resolver has to see through an overlay,
// because the Tasks row's navigation is an `<a>` stretched over the whole row
// and the title underneath it is what carries the caption — `event.target`
// alone answers "the link" and the caption never appears. The placement has to
// flip near a viewport edge, because the version before this one was positioned
// against its own element and hung outside the scroller on the last cell of a
// row.
//
// Read out of the source rather than run in a DOM: bun's test runner has no
// layout, so `elementsFromPoint` and `offsetWidth` are both zero there — a test
// that "passed" against a fake would not have caught either bug. What is checked
// here is the shape of the decisions; the geometry was verified in a real
// browser (see the PR).
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = readFileSync(join(import.meta.dir, "hints.ts"), "utf8");
const CSS = readFileSync(join(import.meta.dir, "../../styles/base.css"), "utf8");

describe("what a point resolves to", () => {
  it("pierces overlays with elementsFromPoint, not just event.target", () => {
    // The bug this exists for: a stretched row link is the topmost element over
    // its own row, so the title beneath it never sees a pointer. Lifting the
    // title above the link would take the row's click with it, so the piercing
    // belongs in the resolver.
    expect(SRC).toContain("document.elementsFromPoint(x, y)");
    expect(SRC).toContain('node.closest("[data-hint]")');
  });

  it("treats an EMPTY hint as an opt-out that stops the walk", () => {
    // This is the whole mechanism behind the Tasks row's dead band: the shield
    // around the folder chip carries `data-hint=""` and sits above the row, so a
    // near-miss resolves to "nothing" instead of walking up to a caption.
    // Returning null on empty — rather than continuing to the next element in
    // the stack — is what makes an opt-out placed ABOVE a caption win.
    expect(SRC).toContain('return (el.getAttribute("data-hint") || "").trim() ? el : null;');
  });

  it("stops piercing at a modal or a popover that opts in with data-hint-stop", () => {
    // The Tasks tab editor's + menu hangs over the list; without the stop,
    // hovering "PR" in it captioned the task row underneath (Akshil, 2026-10-16).
    expect(SRC).toContain('if (node.closest(".modal-overlay")) return null;');
    expect(SRC).toContain('fence ??= node.closest("[data-hint-stop]");');
    const scheduled = readFileSync(join(import.meta.dir, "../../shell/Scheduled.tsx"), "utf8");
    expect(scheduled).toMatch(/className="schedule-view-add-menu"[^>]*data-hint-stop/);
  });

  it("re-asks on a move over a pierce-through surface, because one element can span two answers", () => {
    // The row's stretched link is one continuous element: moving from the title
    // onto the empty space beside it crosses no event boundary, so a handler
    // that only reacted to `pointerover` would leave the caption up over a
    // region that has none. Only such a surface (`data-hint-through`) pays for
    // a hit test per move; everywhere else over/out are enough (2026-10-09).
    const move = SRC.slice(SRC.indexOf("function onMove"));
    const body = move.slice(0, move.indexOf("\n}"));
    expect(body).toContain("hintAt(e.clientX, e.clientY, e.target)");
    expect(body).toContain("if (!el) {");
    expect(body).toContain("throughAt(e.target)");
  });

  it("listens in the CAPTURE phase", () => {
    // Several rows on this page call `stopPropagation` on their own pointer
    // events; a bubble-phase listener would be silenced for everything inside
    // them.
    for (const type of ["pointerover", "pointermove", "pointerout"]) {
      expect(SRC).toContain(`document.addEventListener("${type}", `);
    }
    expect(SRC).toMatch(/addEventListener\("pointerover", onOver, true\)/);
  });
});

describe("where the panel lands", () => {
  it("follows the pointer, offset clear of the cursor", () => {
    // Positioned at the CURSOR, which is the one placement that cannot caption
    // the wrong row — the failure of the CSS panel it replaces. Below and right,
    // so it never covers the thing being pointed at.
    expect(SRC).toContain("const OFFSET_X = 12");
    expect(SRC).toContain("const OFFSET_Y = 18");
    expect(SRC).toContain("p.style.left = `${Math.round(left)}px`");
  });

  it("flips at a viewport edge rather than clamping", () => {
    // Clamping would slide the panel under the cursor, covering the ink it is
    // explaining. Verified in a browser: at the row's time cell, 787px into an
    // 854px viewport, the panel drew to the LEFT of the cursor and inside the
    // viewport.
    expect(SRC).toContain("left = Math.max(EDGE, x - OFFSET_X - w)");
    expect(SRC).toContain("top = Math.max(EDGE, y - OFFSET_Y - h)");
  });

  it("is fixed, un-clippable and never takes the pointer", () => {
    const rule = CSS.slice(CSS.indexOf(".hint-panel {"));
    const body = rule.slice(0, rule.indexOf("}"));
    // `fixed` on a child of <body> is outside every `overflow` on the page —
    // the other half of the old panel's clipping bug.
    expect(body).toContain("position: fixed");
    // A panel 12px from the cursor is one the cursor can reach; taking the
    // pointer would hide it and flicker forever.
    expect(body).toContain("pointer-events: none");
    // Hidden by `display`, so a stale width cannot be measured before the next
    // show's text lands.
    expect(body).toContain("display: none");
    expect(CSS).toContain(".hint-panel.is-on {");
  });

  it("has no delay and no transition — that is the point", () => {
    // The whole reason this module exists: a native `title` waits four to five
    // seconds on the first hover of a session, and that delay is the browser's
    // and unreachable from CSS.
    const rule = CSS.slice(CSS.indexOf(".hint-panel {"));
    const body = rule.slice(0, rule.indexOf("}"));
    expect(body).not.toContain("transition");
    expect(SRC).not.toContain("setTimeout");
  });
});

describe("what it cleans up after", () => {
  it("hides on press, scroll and blur", () => {
    // A scroll invalidates the viewport coordinates the panel is pinned to; a
    // press means the reader has decided and, on a control that navigates,
    // would otherwise outlive the page.
    expect(SRC).toContain('addEventListener("pointerdown", hideHint, true)');
    expect(SRC).toContain('addEventListener("scroll", hideHint, true)');
    expect(SRC).toContain('addEventListener("blur", hideHint)');
  });

  it("empties the panel when it hides", () => {
    // Stale content in a hidden panel is content that flashes on the next
    // show, before that show's own text lands. `replaceChildren` rather than
    // `textContent = ""`, because a columnised caption leaves an element
    // behind, not a string.
    const hide = SRC.slice(SRC.indexOf("export function hideHint"));
    expect(hide.slice(0, hide.indexOf("\n}"))).toContain("panel.replaceChildren()");
  });

  it("installs once", () => {
    expect(SRC).toContain("if (installed || typeof document === \"undefined\") return;");
    expect(SRC).toContain("installed = true;");
  });

  it("keeps itself out of the accessibility tree", () => {
    // Every element that opts in carries its own accessible name, so announcing
    // this panel too would say the same sentence twice.
    expect(SRC).toContain('panel.setAttribute("aria-hidden", "true")');
  });

  it("answers a keyboard focus as well as a pointer", () => {
    // A control whose only explanation is its hint is one a keyboard cannot
    // understand without this.
    expect(SRC).toContain('addEventListener("focusin", onFocus, true)');
    expect(SRC).toContain("el.getBoundingClientRect()");
  });
});

describe("the task row's two-line form", () => {
  const SRC = readFileSync(new URL("./hints.ts", import.meta.url), "utf8");
  it("opts in on the ATTRIBUTE, and draws whichever lines it was given", () => {
    // Title + reply: the List row. Reply alone: the Board card (Akshil,
    // 2026-09-20: "let's not show the title, only the last reply"). Neither:
    // not this form — the plain `data-hint` draws instead.
    expect(SRC).toContain('if (!el.hasAttribute("data-hint-title")) return false;');
    expect(SRC).toContain("if (!title && !reply) return false;");
    expect(SRC).toMatch(/if \(title\) \{[\s\S]*?hint-task-title/);
    expect(SRC).toMatch(/if \(reply\) \{[\s\S]*?hint-task-reply/);
  });
  it("the reply-only form starts at the cursor and reads narrow — the band is the row's", () => {
    // Akshil, 2026-09-20: the 80%-band clamp is for the two-line row caption;
    // the Board card's reply-only caption is placed like every other hint.
    expect(SRC).toContain('p.classList.toggle("is-reply", !title);');
    expect(SRC).toContain('if (p.classList.contains("is-task") && !p.classList.contains("is-reply")) {');
    const CSS = readFileSync(new URL("../../styles/tasks.css", import.meta.url), "utf8");
    expect(CSS).toMatch(/\.hint-panel\.is-task\.is-reply \{\s*max-width: min\(46ch, 60vw\);/);
  });
  it("the Board card asks for the reply only, and has no caption without one", () => {
    const VIEWS = readFileSync(new URL("../../shell/ScheduleTaskViews.tsx", import.meta.url), "utf8");
    expect(VIEWS).toContain('data-hint={lockedDraft ? "Finish the draft to run it." : task.last_reply || ""}');
    expect(VIEWS).toContain('data-hint-title=""');
    expect(VIEWS).toContain('data-hint-reply={lockedDraft ? "" : task.last_reply || ""}');
  });
});

describe("the task's row in one line (a rail ring's hover, 2026-11-16)", () => {
  const SRC = readFileSync(new URL("./hints.ts", import.meta.url), "utf8");
  const TASKS_CSS = readFileSync(new URL("../../styles/tasks.css", import.meta.url), "utf8");
  const fn = (name: string) => {
    const at = SRC.indexOf(`function ${name}(`);
    expect(at).toBeGreaterThan(-1);
    return SRC.slice(at, SRC.indexOf("\n}\n", at));
  };
  const rule = (sel: string) => {
    const at = TASKS_CSS.indexOf(`${sel} {`);
    expect(at).toBeGreaterThan(-1);
    return TASKS_CSS.slice(at, TASKS_CSS.indexOf("}", at));
  };

  it("opts in on its own attribute, beside the task form's — and needs a title", () => {
    // `data-hint-row` on a host that already carries `data-hint-title` /
    // `data-hint-reply`: a host without it keeps the two-line caption, and a
    // row with no title is no row (the plain hint draws).
    const row = fn("renderRowHint");
    expect(row).toContain('if (!el.hasAttribute("data-hint-row")) return false;');
    expect(row).toContain("if (!title) return false;");
  });

  it("the row form is asked FIRST and the other two forms stand down for it", () => {
    const show = fn("show");
    expect(show).toContain("const row = renderRowHint(p, el);");
    expect(show).toContain('p.classList.toggle("is-row", row);');
    expect(show).toContain("const task = !row && renderTaskHint(p, el);");
    expect(show).toContain('if (!row && !task) renderHint(p, el.getAttribute("data-hint") || "");');
    // A host that is NOT a row must not inherit the last row's width.
    expect(show).toContain('p.style.removeProperty("--hint-row-room");');
    expect(show.indexOf("renderRowHint(p, el)")).toBeLessThan(show.indexOf("renderTaskHint(p, el)"));
  });

  it("draws title, count, time — no mark, number or reply (2026-11-17)", () => {
    // "strip the left part, that is status and task id, keep the time and
    // count as is" — and no subtitle ("not subtitle as well").
    const row = fn("renderRowHint");
    const order = ['"hint-row-title"', '"hint-row-count"', '"hint-row-time"'].map((c) => row.indexOf(c));
    expect(order.every((i) => i > -1)).toBe(true);
    expect([...order].sort((x, y) => x - y)).toEqual(order);
    for (const gone of ["hint-row-mark", "hint-row-id", "hint-row-reply", "cloneNode"]) expect(row).not.toContain(gone);
    for (const attr of ["data-hint-id", "data-hint-reply"]) expect(row).not.toContain(attr);
    // A fact that was not given leaves no seat.
    expect(row).toContain("if (count) {");
    expect(row).toContain('if (when) row.append(span("hint-row-time", when));');
  });

  it("every word a task supplies goes in as TEXT, never as markup", () => {
    // A title is whatever a chat said; only the count's glyph — a constant
    // of this file — is written as HTML.
    const row = fn("renderRowHint");
    expect(row).toContain("s.textContent = text;");
    expect(row).not.toContain("innerHTML");
    expect((row.match(/insertAdjacentHTML/g) ?? []).length).toBe(1);
    expect(row).toContain('c.insertAdjacentHTML("beforeend", ROW_COUNT_ICON);');
    expect(SRC).toMatch(/const ROW_COUNT_ICON =\n\s*'<svg /);
  });

  it("says which window the ring opens, so only that one is dimmed (2026-11-17)", () => {
    // "it darkens both instead of only … one of the window".
    const row = fn("renderRowHint");
    expect(row).toContain('else p.setAttribute("data-row-window", win === "b" ? "b" : "a");');
    // A rail door that replaces no window (Search, the expand button, 2026-11-23) dims none.
    expect(row).toContain('if (win === "none") p.removeAttribute("data-row-window");');
    // The mark goes with the row: a caption that follows must not carry it.
    expect(fn("show")).toContain('p.removeAttribute("data-row-window");');
    expect(fn("hideHint")).toContain('panel.removeAttribute("data-row-window");');
  });

  it("is as wide as its words, not as the window — up to the caption's measure and the room beside the column (2026-11-18)", () => {
    // "the width, make it not the same width as the window, we can have it
    // less or more … basically it is fine if it is coincidence".
    const row = fn("renderRowHint");
    // No inline width, no window to copy one from.
    expect(row).not.toContain("p.style.width");
    expect(row).not.toContain("data-hint-width");
    expect(SRC).not.toContain("liveWidth");
    // All it says is the room: the panel never runs past the column's edge.
    expect(row).toContain("const room = rowEdge(el) - 8 - EDGE;");
    expect(row).toContain('p.style.setProperty("--hint-row-room", `${Math.max(120, Math.round(room))}px`);');
    // …and the mark goes with the row.
    expect(fn("show")).toContain('p.style.removeProperty("--hint-row-room");');
    expect(fn("hideHint")).toContain('panel.style.removeProperty("--hint-row-room");');
    // The measure is the stylesheet's: the task caption's 90ch, or the room.
    const at = TASKS_CSS.indexOf(".hint-panel.is-row {");
    const panel = TASKS_CSS.slice(at, TASKS_CSS.indexOf("\n}\n", at));
    expect(panel).toContain("max-width: min(90ch, var(--hint-row-room, 80vw));");
    expect(panel).not.toMatch(/\n  width:/);
    // The room, worked: beside a column at x=1452 there is plenty; in a
    // 300px-wide viewport the room rules; hard against the left edge, the floor.
    const EDGE = Number(SRC.match(/const EDGE = (\d+);/)?.[1]);
    expect(EDGE).toBeGreaterThan(0);
    const room = (edge: number) => Math.max(120, Math.round(edge - 8 - EDGE));
    expect(room(1452)).toBe(1452 - 8 - EDGE);
    expect(room(252)).toBe(252 - 8 - EDGE);
    expect(room(60)).toBe(120);
  });

  it("stands against the column's edge, where its windows stand — not against the one ring", () => {
    expect(fn("rowEdge")).toContain('const col = el.closest("[data-hint-edge]") ?? el;');
    expect(fn("rowEdge")).toContain("return col.getBoundingClientRect().left;");
    const place = fn("placeBeside");
    expect(place).toContain('const edge = p.classList.contains("is-row") ? rowEdge(el) : r.left;');
    expect(place).toContain("const left = Math.max(EDGE, edge - 8 - w);");
  });

  it("a row raised by a scroll under a resting pointer is marked passing; a pointer somewhere new, or the keyboard, clears it", () => {
    // The scroll that hides the hint also arms the mark…
    expect(SRC).toContain('window.addEventListener("scroll", onScrolled, true);');
    const scrolled = SRC.slice(SRC.indexOf("function onScrolled"));
    expect(scrolled.slice(0, scrolled.indexOf("\n}"))).toContain("passing = true;");
    // …a row shown while it is armed wears it, and only a row…
    const show = SRC.slice(SRC.indexOf("function show("));
    expect(show.slice(0, show.indexOf("\n}"))).toContain('p.classList.toggle("is-passing", row && passing);');
    // …and it goes when a pointer event reports a NEW spot: the events a
    // scroll causes under a pointer at rest carry the spot it already had.
    const pointed = SRC.slice(SRC.indexOf("function pointed("));
    const body = pointed.slice(0, pointed.indexOf("\n}"));
    expect(body).toContain("if (known && e.clientX === pointerX && e.clientY === pointerY) return;");
    expect(body.indexOf("return;")).toBeLessThan(body.indexOf("passing = false;"));
    // The FIRST event seen is a baseline, not a move (CodeRabbit on #2320): a
    // pointer resting on the rail at load has no earlier spot to compare
    // with, so its first scroll-made event must record the spot and leave
    // the mark armed.
    expect(SRC).toContain("let pointerX = Number.NaN;");
    expect(body).toContain("const known = !Number.isNaN(pointerX) && !Number.isNaN(pointerY);");
    const record = body.indexOf("pointerY = e.clientY;");
    const baseline = body.indexOf("if (!known) return;");
    expect(record).toBeGreaterThan(-1);
    expect(baseline).toBeGreaterThan(record);
    expect(baseline).toBeLessThan(body.indexOf("passing = false;"));
    expect(body).toContain('panel.classList.remove("is-passing");');
    for (const fn of ["function onOver(", "function onMove("]) {
      const at = SRC.indexOf(fn);
      expect(SRC.slice(at, at + 80)).toContain("pointed(e);");
    }
    // The keyboard's hint is the reader's own.
    const focus = SRC.slice(SRC.indexOf("function onFocus("));
    const fbody = focus.slice(0, focus.indexOf("\n}"));
    expect(fbody.indexOf("passing = false;")).toBeGreaterThan(-1);
    expect(fbody.indexOf("passing = false;")).toBeLessThan(fbody.indexOf("show(el"));
    // A hide takes the mark down with the row.
    const hide = SRC.slice(SRC.indexOf("export function hideHint"));
    expect(hide.slice(0, hide.indexOf("\n}"))).toContain('panel.classList.remove("is-passing");');
  });

  it("says which window is dimmed on the root element — while a row is up and not passing, and at no other time (2026-11-18)", () => {
    const mark = fn("markRowDim");
    expect(SRC).toContain('const ROW_DIM_ATTR = "data-rail-row-dim";');
    // Up, a row, and the reader's own: all three, read off the panel.
    expect(mark).toContain(
      'const dims = !!panel && panel.classList.contains("is-on") && panel.classList.contains("is-row") && !panel.classList.contains("is-passing");',
    );
    expect(mark).toContain('const win = dims ? panel!.getAttribute("data-row-window") : null;');
    // Written only when it changes: a pointer move over the same ring shows
    // the same row again, and must cost no restyle.
    expect(mark).toContain("if (root.hasAttribute(ROW_DIM_ATTR)) root.removeAttribute(ROW_DIM_ATTR);");
    expect(mark).toContain("if (root.getAttribute(ROW_DIM_ATTR) !== win) root.setAttribute(ROW_DIM_ATTR, win);");
    // Every place the three facts change says so: the row coming up, the row
    // going, and the passing mark lifting under a pointer that moved.
    const body = (name: string) => {
      const from = SRC.slice(SRC.indexOf(name));
      return from.slice(0, from.indexOf("\n}"));
    };
    const show = body("function show(");
    expect(show.indexOf("markRowDim();")).toBeGreaterThan(show.indexOf('p.classList.add("is-on");'));
    const hide = body("export function hideHint");
    expect(hide.indexOf("markRowDim();")).toBeGreaterThan(hide.indexOf('panel.classList.remove("is-passing");'));
    const pointed = body("function pointed(");
    expect(pointed.indexOf("markRowDim();")).toBeGreaterThan(pointed.indexOf('panel.classList.remove("is-passing");'));
  });

  it("a hide takes the row form and its width with it", () => {
    // The panel is shared: a plain hint shown next must not come up a 420px
    // row-shaped box.
    const hide = SRC.slice(SRC.indexOf("export function hideHint"));
    const body = hide.slice(0, hide.indexOf("\n}"));
    expect(body).toContain("panel.replaceChildren();");
    expect(body).toContain('panel.classList.remove("is-row");');
    expect(body).toContain('panel.style.removeProperty("--hint-row-room");');
  });

  it("the stylesheet: one line, only the title and the reply give", () => {
    const panel = rule(".hint-panel.is-row");
    expect(panel).toContain("box-sizing: border-box;");
    // The app's own popover dress, not the window's ground (2026-11-17:
    // "check other places in our platform … just make sure it is visible
    // enough, doesn't mix in with the bg"): a hovered Tasks row's ground, the
    // chat popovers' strong edge and shadow. No dimming of the window behind.
    expect(panel).toContain("background: var(--row-bg-hover);");
    expect(panel).not.toContain("background: var(--bg);");
    expect(panel).toContain("border-color: var(--nt-card-border-strong);");
    expect(panel).toContain("box-shadow: 0 6px 24px var(--shadow-md);");
    expect(TASKS_CSS).not.toContain("is-spot");
    // While the row is up the rail's windows stand under a light scrim
    // (2026-11-17: "let's do scrim 30"): 55% of the app's modal scrim token —
    // 30% black dark, 22% light — over the card, taking no pointer.
    expect(TASKS_CSS).toContain(
      '.claude-rail-peek > .claude-rail-peek-card::after,\n.modal-popover .modal-dialog.new-task-dialog::after {\n  content: "";\n  position: absolute;\n  inset: 0;\n  z-index: 50;\n  border-radius: inherit;\n  background: color-mix(in srgb, var(--scrim) 55%, transparent);\n  opacity: 0;\n  pointer-events: none;\n  transition: opacity var(--dur-med) var(--ease-out);\n}',
    );
    // It fades in and out ("a transition fade for this scrim"): only its
    // opacity moves, and the card is never made a positioned box for it — its
    // resize grips are earlier siblings and would end up under it.
    // …and the + New task popover with them (2026-11-17: "scrim should apply
    // for + new button, bots and tasks as well"): window A in the Modal
    // chassis, named beside the cards. Its `::before` is the accent line.
    expect(TASKS_CSS).toContain(
      ':root[data-rail-row-dim="a"] .claude-rail-peek:not(#claude-rail-fav-peek, .claude-rail-bot-peek) > .claude-rail-peek-card::after,\n:root[data-rail-row-dim="a"] .modal-popover .modal-dialog.new-task-dialog::after,\n:root[data-rail-row-dim="b"] .claude-rail-peek:is(#claude-rail-fav-peek, .claude-rail-bot-peek) > .claude-rail-peek-card::after {\n  opacity: 1;\n}',
    );
    // No scrim for a row the SCROLL brought (2026-11-17: "when I scroll there
    // is a little flash of the overlay that comes in and goes out"), and none
    // that dims BOTH windows (2026-11-17: "it darkens both instead of only …
    // one of the window"): every "on" rule names the window hints.ts wrote on
    // the root, which it writes only for a row that is not passing.
    expect(TASKS_CSS).not.toContain(":root[data-rail-row-dim] ");
    // NEVER ASKED WITH `:has()` ON THE PAGE'S ROOT (2026-11-18: the app "feels
    // a bit slow, especially when moving around and resizing the tasks"): a
    // `:has()` anchored on body, html or :root with a descendant after it
    // restyles the whole document on every element inserted or removed.
    // (The rules, not the comments that name the mistake.)
    const rules = TASKS_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(rules).not.toMatch(/(^|[\s,}])(body|html|:root)[^,{]*:has\([^{]*\)\s+[^,{]+[,{]/m);
    expect(rules).not.toContain(".hint-panel.is-row.is-on[data-row-window");
    const newTask = readFileSync(join(import.meta.dir, "../../styles/new-task.css"), "utf8");
    expect(newTask).toContain(".new-task-dialog::before {");
    expect(newTask).not.toContain(".new-task-dialog::after");
    expect(newTask).toMatch(/\n\.new-task-dialog \{[^}]*overflow: hidden;/);
    expect(TASKS_CSS).not.toContain(".claude-rail-peek-card {\n  position: relative;");
    const rail = readFileSync(join(import.meta.dir, "../../styles/claude-rail.css"), "utf8");
    expect(rail).toMatch(/\n\.claude-rail-peek \{[^}]*position: fixed;/);
    const tokens = readFileSync(join(import.meta.dir, "../../styles/tokens.css"), "utf8");
    expect(tokens).toContain("--scrim: rgba(0, 0, 0, 0.55);");
    expect(tokens).toContain("--scrim: rgba(0, 0, 0, 0.4);");
    // The same recipe the chat's popovers wear.
    const composer = readFileSync(join(import.meta.dir, "../../apps/claude/styles/composer.css"), "utf8");
    expect(composer).toMatch(/\.c-kebabpop \{[^}]*border: 1px solid var\(--c-border-strong\);[^}]*box-shadow: 0 6px 24px var\(--c-shadow\);/);
    expect(panel).not.toContain("max-width: none;");
    // THE NAME IS NEVER CLAMPED (2026-11-17: "get rid of truncation … don't
    // truncate it"): the panel wraps, the title has no ellipsis and is the
    // row's slack; the count and the time keep their width at the right end.
    expect(panel).toContain("white-space: normal;");
    expect(panel).not.toContain("white-space: nowrap;");
    expect(panel).toContain("padding: 9px 12px;");
    expect(rule(".hint-row")).toContain("display: flex;");
    expect(rule(".hint-row")).toContain("align-items: baseline;");
    expect(rule(".hint-row")).not.toMatch(/\n  height:/);
    expect(rule(".hint-row-title")).toMatch(/flex: 1 1 auto;\s*min-width: 0;/);
    expect(rule(".hint-row-title")).not.toContain("text-overflow");
    expect(rule(".hint-row-title")).not.toContain("overflow: hidden;");
    expect(TASKS_CSS).toMatch(/\.hint-row-count,\n\.hint-row-time \{\s*flex: 0 0 auto;/);
    for (const gone of [".hint-row-mark", ".hint-row-id", ".hint-row-reply"]) expect(TASKS_CSS).not.toContain(gone);
  });
});

// The fence, run rather than read: a stack of fake nodes stands in for
// `elementsFromPoint` (topmost first), each knowing its ancestors.
describe("a data-hint-stop is a fence, not a wall (2026-11-29)", () => {
  type Fake = { attrs: Record<string, string>; parent: Fake | null; cls?: string };
  const node = (parent: Fake | null, attrs: Record<string, string> = {}, cls?: string): Fake => ({ attrs, parent, cls });
  const asEl = (f: Fake): Element =>
    ({
      getAttribute: (k: string) => f.attrs[k] ?? null,
      contains: (other: Element) => {
        for (let up: Fake | null = (other as unknown as { __f: Fake }).__f; up; up = up.parent) if (up === f) return true;
        return false;
      },
      closest: (sel: string) => {
        for (let up: Fake | null = f; up; up = up.parent) {
          for (const part of sel.split(",").map((s) => s.trim())) {
            const attr = /^\[([\w-]+)\]$/.exec(part)?.[1];
            if (attr && attr in up.attrs) return asEl(up);
            if (part.startsWith(".") && up.cls === part.slice(1)) return asEl(up);
          }
        }
        return null;
      },
      __f: f,
    }) as unknown as Element;
  const withStack = async (stack: Fake[], run: (at: (typeof import("./hints"))["hintAt"]) => void) => {
    const g = globalThis as { document?: unknown };
    const hadKey = "document" in g;
    const had = g.document;
    const { hintAt } = await import("./hints");
    g.document = { elementsFromPoint: () => stack.map(asEl) };
    try {
      run(hintAt);
    } finally {
      // Put the global back exactly as it was: a key left holding `undefined`
      // reads as "a DOM exists" to every later file in this worker.
      if (hadKey) g.document = had;
      else delete g.document;
    }
  };
  const page = node(null);
  const row = node(page, { "data-hint": "Row under the window" });
  const win = node(page, { "data-hint-stop": "" });
  const close = node(win, { "data-hint": "Close" });
  const grip = node(win);
  const body = node(win);

  it("a grip over the window's own Close still lets Close caption", async () => {
    await withStack([grip, close, row], (at) => {
      expect(at(0, 0, null)?.getAttribute("data-hint")).toBe("Close");
    });
  });

  it("an un-hinted spot in the window never captions the row beneath it", async () => {
    await withStack([body, win, row], (at) => {
      expect(at(0, 0, null)).toBeNull();
    });
  });

  it("without a stop the walk still pierces to the row (the stretched-link case)", async () => {
    const link = node(page);
    await withStack([link, row], (at) => {
      expect(at(0, 0, null)?.getAttribute("data-hint")).toBe("Row under the window");
    });
  });
});
