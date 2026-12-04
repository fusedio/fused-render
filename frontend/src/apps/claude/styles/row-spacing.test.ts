// Stylesheet-text tests for the tool-row label and the transcript's spacing.
// jsdom has no layout, so what is pinned here is the rule text itself.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (f: string) => readFileSync(join(import.meta.dir, f), "utf8");
const transcript = read("transcript.css");

/** The declaration block of the first rule whose selector list contains `sel`. */
function block(css: string, sel: string): string {
  const i = css.indexOf(sel);
  if (i < 0) return "";
  const open = css.indexOf("{", i);
  return css.slice(open + 1, css.indexOf("}", open));
}

describe("tool / streak row label", () => {
  test("the label fills the row; clock, chip, chevron stay flex:none", () => {
    const label = block(transcript, ".chat-root .toolrow > .row-label,");
    expect(label).toContain("flex: 1 1 auto;");
    expect(label).toContain("min-width: 0;");
    expect(block(transcript, ".chat-root .row-label {")).toContain("text-overflow: ellipsis;");
    const fixed = block(transcript, ".chat-root .toolrow > .row-ico,");
    expect(fixed).toContain("flex: none;");
    expect(transcript).toContain(".chat-root .toolrow > .row-stamp,");
    expect(transcript).toContain(".chat-root .toolrow > .row-chev,");
  });
});

describe("working line shares the tool-row grid", () => {
  test("12px of air above, 16px mark, right padding for the chevron cell", () => {
    expect(block(transcript, ".chat-root .turn.working {")).toContain("margin-top: 12px;");
    const ico = block(transcript, ".chat-root .turn.working .row-ico svg");
    expect(ico).toContain("width: 16px;");
    expect(ico).toContain("height: 16px;");
    expect(block(transcript, ".chat-root .turn.working .meta {")).toContain("padding-inline-end: 18px;");
  });
});

describe("working line never overlaps the block above", () => {
  test("no negative margin-top on any working-line / tailpin rule; its own 12px collapses with a 16px turn margin", () => {
    expect(block(transcript, ".chat-root .turn {")).toContain("margin: 0 0 16px;");
    expect(block(transcript, ".chat-root .turn.working {")).toContain("margin-top: 12px;");
    const rules = [...transcript.matchAll(/([^{}]*(?:\.turn\.working|\.chat-tailpin)[^{}]*)\{([^}]*)\}/g)];
    expect(rules.length).toBeGreaterThan(0);
    for (const [, sel, body] of rules) {
      expect(`${sel.trim()} { ${body} }`).not.toMatch(/margin(-block)?-(top|start)\s*:\s*-|margin\s*:\s*-/);
    }
  });
});

describe("prose gap around a subagent card", () => {
  test("the agent card is a row group in the 0.65rem prose-gap rule", () => {
    const rule = block(transcript, ".chat-root .seg-block + .toolchip,");
    expect(rule).toContain("margin-top: 0.65rem;");
    const i = transcript.indexOf(".chat-root .seg-block + .toolchip,");
    const sels = transcript.slice(i, transcript.indexOf("{", i));
    expect(sels).toContain(".chat-root .seg-block + .agent-card-wrap,");
    expect(sels).toContain(".chat-root .agent-card-wrap + .seg-block,");
  });
});

describe("air under the Worked-for fold", () => {
  test("a subagent card, notice row and live row get the same gap as prose", () => {
    const i = transcript.indexOf(".chat-root .exchange-fold + .seg-block");
    const sels = transcript.slice(i, transcript.indexOf("{", i));
    expect(block(transcript, ".chat-root .exchange-fold + .seg-block")).toContain("margin-top: 16px;");
    expect(sels).toContain(".chat-root .exchange-fold + .agent-card-wrap");
    expect(sels).toContain(".chat-root .exchange-fold + .seg-notice");
    expect(sels).toContain(".chat-root .exchange-fold + .live-tail");
  });
});

describe("rail clearance", () => {
  test("a rail-bearing log keeps its text 40px off the left edge", () => {
    const b = block(transcript, ".chat-root:not(.chat-compact) .chat-logwrap.has-rail .chat-log {");
    expect(b).toContain("padding-left: max(20px, calc(40px - max(0px, (100% - 720px) / 2)));");
  });
});

describe("the inline mark beside a reply that opens with a list", () => {
  // Akshil, 2026-12-04: the floated disc sat on the first bullet. A float
  // moves line boxes, not a list's markers or a quote's rule, so the first
  // block stands beside it as its own formatting context.
  test("a first-block list or quote is a flow root, for both seats of the mark", () => {
    const sel =
      ".chat-root .turn.assistant .dot.is-inline + .seg-text > :is(ul, ol, blockquote):first-child,\n" +
      ".chat-root .turn.assistant .dot.is-inline + .seg-block > .seg-text > :is(ul, ol, blockquote):first-child {";
    expect(transcript).toContain(sel);
    expect(block(transcript, sel)).toContain("display: flow-root;");
    // Not `overflow`: an item's own content is never clipped.
    expect(block(transcript, sel)).not.toContain("overflow");
  });
});
