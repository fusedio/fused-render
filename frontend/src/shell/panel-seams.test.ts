// The draggable seam in the shell — page | the window's right panel (the
// sidebar is a fixed rail with no seam) — and the two rules it keeps:
//
//   1. WHAT LIGHTS UP IS THE HAIRLINE, NOT THE HIT BOX. The seam is a 1px line
//      with a 5px invisible target around it, and it used to paint that whole
//      target on hover: the line appeared to grow five-fold under the cursor
//      (Akshil, 2026-09-10 — the seams read "a bit thick").
//   2. THE SIDE COLUMN'S SEAM IS DRAWN FROM OUTSIDE THE COLUMN. It used to be a
//      pseudo-element inside it, and the native chat — `position: relative` boxes
//      with an opaque ground — painted straight over it, so the flag-on path had
//      no left border at all.
//
// Both are CSS-only facts about paint order, which no render test can see, so
// they are asserted against the stylesheets themselves. Under shell/ rather
// than apps/explorer/ because the file also holds the shell sidebar to having
// no seam (sidebar.css).
//
// The glow that rides the accent eases with it and is bounded at 3px: at 4px
// the lit band measured ~9px, wider than the wash this replaced.
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const STYLES = join(import.meta.dir, "../styles");
const read = (name: string) => readFileSync(join(STYLES, name), "utf8");

const SIDEBAR_CSS = read("sidebar.css");
const PREVIEW_CSS = read("preview.css");

/** A rule's declarations, comments stripped — the headstones in this repo name
 *  the properties they no longer set, and a substring search finds those. */
function block(css: string, selector: string): string {
  // Anchored at a line start, so a rule is never matched by the tail of a
  // longer selector that ends the same way.
  const at = css.indexOf("\n" + selector + " {");
  expect(at).toBeGreaterThan(-1);
  const open = at + 1 + selector.length + 2;
  const body = css.slice(open, css.indexOf("}", open));
  return body.replace(/\/\*[\s\S]*?\*\//g, "");
}

describe("a draggable seam lights up its hairline, not its hit area", () => {
  it("gives the sidebar no seam: it is a fixed rail, never resized", () => {
    expect(SIDEBAR_CSS).not.toContain(".sidebar-resize-handle");
  });

  it("keeps the side column's divider 1px on hover", () => {
    expect(block(PREVIEW_CSS, ".preview-side-divider:hover::before,\n.preview-side-divider.dragging::before"))
      .toContain("background: var(--seam-hot)");
    // The hit box does not paint any more.
    expect(PREVIEW_CSS).not.toContain(".preview-side-divider:hover,\n.preview-side-divider.dragging {");
  });
});

describe("a seam's glow is bounded and eases with its colour", () => {
  const RULES: Array<[string, string]> = [
    [PREVIEW_CSS, ".preview-side-divider:hover::before,\n.preview-side-divider.dragging::before"],
  ];
  const LINES: Array<[string, string]> = [
    [PREVIEW_CSS, ".preview-side-divider::before"],
  ];

  it("blurs no wider than 3px on every seam", () => {
    for (const [css, sel] of RULES) {
      expect(block(css, sel)).toContain("box-shadow: 0 0 3px color-mix(in srgb, var(--seam-hot) 35%, transparent)");
    }
  });

  it("transitions the glow together with the colour, on every seam", () => {
    for (const [css, sel] of LINES) {
      const body = block(css, sel);
      expect(body).toContain("background var(--dur-fast) var(--ease-out)");
      expect(body).toContain("box-shadow var(--dur-fast) var(--ease-out)");
    }
  });
});

describe("the seam's hot colour is a token, tuned per theme", () => {
  const TOKENS_CSS = read("tokens.css");
  it("is the accent whole on dark and a tint of it on light", () => {
    // Lime on a dark ground is a thread; the light accent is a dark olive and a
    // solid 1px of it read as a black rule (Akshil, 2026-09-10).
    const dark = TOKENS_CSS.slice(0, TOKENS_CSS.indexOf(':root[data-theme="light"]'));
    const light = TOKENS_CSS.slice(TOKENS_CSS.indexOf(':root[data-theme="light"]'));
    expect(dark).toContain("--seam-hot: var(--accent);");
    expect(light).toMatch(/--seam-hot: color-mix\(in srgb, var\(--accent\) \d+%, var\(--bg-alt\)\);/);
  });
  it("is what every seam lights up in — no seam reaches for --accent directly", () => {
    for (const css of [SIDEBAR_CSS, PREVIEW_CSS]) {
      const rules = css.match(/\n\.[^{]*(resize-handle|preview-side-divider)[^{]*\{[^}]*\}/g) ?? [];
      for (const rule of rules) {
        const body = rule.replace(/\/\*[\s\S]*?\*\//g, "");
        expect(body).not.toContain("background: var(--accent)");
      }
    }
  });
});

describe("the side column's left border survives what the column frames", () => {
  it("draws the seam from the divider, outside the column", () => {
    const line = block(PREVIEW_CSS, ".preview-side-divider::before");
    expect(line).toContain("background: var(--border)");
    expect(line).toContain("width: 1px");
    // 3px in: the divider's negative margins pull the column 2px back over it,
    // so the column's left edge is this box's left + 3.
    expect(line).toContain("left: 3px");
    expect(line).toContain("top: 0");
    expect(line).toContain("bottom: 0");
    // It must never eat the drag it belongs to.
    expect(line).toContain("pointer-events: none");
    // And the divider has to be a positioning context for it.
    expect(block(PREVIEW_CSS, ".preview-side-divider")).toContain("position: relative");
  });

  it("no longer draws it inside the column, where the chat painted over it", () => {
    // `.chat-root` / `.c-chat` are `position: relative` with an opaque
    // `--c-panel` ground and come later in the DOM than a z-index:auto pseudo,
    // so they covered the line — on the native path only, because the legacy
    // iframe is a static box and painted under it.
    expect(PREVIEW_CSS).not.toContain(".preview-side::before {");
  });

  it("outranks the column's own grounds AND its pinned card", () => {
    // z-index 3: above every z-index:auto positioned box the column paints
    // (`.chat-root`, `.c-chat`, whose opaque ground was the bug) and above the
    // z-index 2 boxes inside the chat (the open card used to be a sticky pin at
    // 2; it is plain flow now), which at a tie would win on tree order.
    // Still under the chat's transient popovers (4, 5), which should pass over.
    expect(block(PREVIEW_CSS, ".preview-side-divider")).toContain("z-index: 3");
  });
});
