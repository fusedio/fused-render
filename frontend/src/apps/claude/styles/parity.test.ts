// Chat text zoom policy, read off every chat stylesheet: ⌘+ / ⌘− / ⌘0
// (platform/lib/chat-zoom.ts) scale chat text through ONE variable, so a literal
// px font-size or line-height left behind is a line that stays put while the rest
// of the chat grows (and a px line-height that does not grow clips its own text).
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

/** Comments out, so a declaration quoted in prose is not mistaken for a rule. */
const strip = (raw: string): string => raw.replace(/\/\*[\s\S]*?\*\//g, "");

test("chat text zoom — every px size in the chat sheets follows --c-zoom", () => {
  const SHEETS = ["ann", "chat", "composer", "filepreview", "home", "pane", "sched", "tasks", "transcript"];
  for (const name of SHEETS) {
    const css = strip(readFileSync(new URL(`./${name}.css`, import.meta.url), "utf8"));
    expect(css.match(/(font-size|line-height):\s*[0-9.]+px\s*;/g) ?? [], name).toEqual([]);
  }
});
