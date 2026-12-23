// Every transcript row reads at one type scale: its label at --c-fs-read and
// its meta (status word, model, clock, detail) at --c-fs-meta. Rows that set a
// literal px size drift apart one selector at a time, so a literal here fails.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const css = readFileSync(join(import.meta.dir, "../styles/transcript.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

const LABEL = "calc(var(--c-fs-read) * var(--c-zoom, 1))";
const META = "calc(var(--c-fs-meta) * var(--c-zoom, 1))";

// selector → the token its font-size must use
const ROWS: Record<string, string> = {
  ".chat-root .toolrow": LABEL,
  ".chat-root .seg-notice-row": LABEL,
  ".chat-root .agent-card-title": LABEL,
  ".chat-root .exchange-fold-btn": LABEL,
  ".chat-root .turn.working": LABEL,
  ".chat-root .row-meta": META,
  ".chat-root .seg-notice-word": META,
  ".chat-root .agent-card-detail": META,
  ".chat-root .agent-card-side": META,
  ".chat-root .turn.working .meta": META,
};

function fontSizesFor(selector: string): string[] {
  const out: string[] = [];
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const sels = m[1]!.split(",").map((s) => s.trim());
    if (!sels.includes(selector)) continue;
    const fs = /font-size:\s*([^;]+);/.exec(m[2]!);
    if (fs) out.push(fs[1]!.trim());
  }
  return out;
}

for (const [selector, token] of Object.entries(ROWS)) {
  test(`${selector} reads at the row scale`, () => {
    const sizes = fontSizesFor(selector);
    expect(sizes.length).toBeGreaterThan(0);
    for (const s of sizes) expect(s).toBe(token);
  });
}
