// Assertions run against the `marked` stage through the module's own Marked instance (parseMdStage), the same way apps/claude/protocol/markdown.test.ts does: DOMPurify cannot run in bun (no DOM,
// so md() takes its documented `<pre>` fallback there), and what these cover is what the reader sees — a table is a
// table, the bot's raw HTML is text, links open away — not the sanitizer.
import { describe, expect, test } from "bun:test";

import { Marked } from "marked";

import { esc } from "./format";
import { md, parseMdStage } from "./md";

const parse = parseMdStage;

describe("md", () => {
  test("empty and nullish input", () => {
    expect(md("")).toBe("");
    expect(md("  \n")).toBe("");
    expect(md(null)).toBe("");
    expect(md(undefined)).toBe("");
  });
  test("a GFM pipe table is a real table (the Restic vs Cryptomator report)", () => {
    const html = parse("| | A: Restic | B: Cryptomator |\n|---|---|---|\n| What it is | A backup tool | A vault |\n| S3 | Built in | Not built in |\n");
    expect(html).toContain('<div class="tablewrap"><table>');  // the wrap is the sideways scroller (Bugbot, #1556)
    expect(html).toContain('<th class="nw">A: Restic</th>');
    expect(html).toContain('<td class="nw">What it is</td>');
    expect(html).toContain('<td class="nw">Not built in</td>');
    expect(html).not.toContain("|");
  });
  test("a lone `~` is text, `~~` strikes (the Claude funnel's rule, 2026-11-08)", () => {
    expect(parseMdStage("~105 MB raw file (~4 M rows)")).not.toContain("<del>");
    expect(parseMdStage("~105 MB raw file (~4 M rows)")).toContain("~105 MB raw file (~4 M rows)");
    expect(parseMdStage("keep ~~drop~~ keep")).toContain("<del>drop</del>");
  });

  test("raw HTML the bot writes is text, never markup", () => {
    expect(parse("<script>alert(1)</script>")).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(parse("a <b>bold</b> b")).toContain("&lt;b&gt;bold&lt;/b&gt;");
    expect(parse("<img src=x onerror=alert(1)>")).not.toContain("<img");
  });
  test("links open in a new tab; bare URLs link; code spans keep theirs", () => {
    expect(parse("[site](https://x.io/a)")).toContain('<a href="https://x.io/a" target="_blank" rel="noopener">site</a>');
    expect(parse("see https://x.io/b")).toContain('href="https://x.io/b"');
    expect(parse("`https://x.io/a`")).toContain("<code>https://x.io/a</code>");
  });
  test("• bullets become - bullets before parsing; a line break inside a paragraph is a <br>", () => {
    expect(md("• a\n  • b")).toBe("<pre>- a\n  - b</pre>");  // the no-DOM fallback shows the normalized input
    expect(parse("- a\n- b")).toContain("<li>a</li>");
    expect(parse("a\nb")).toContain("a<br>b");
  });
  test("an unclosed fence at EOF still renders as a code block", () => {
    expect(md("```js\nlet a = 1")).toBe("<pre>```js\nlet a = 1\n```</pre>");  // md() closes it; the no-DOM fallback shows that
    const html = parse("```js\nlet a = 1\n```");
    expect(html).toContain('<pre><code class="language-js">let a = 1');
  });
  test("without a DOM, md() falls back to escaped <pre> rather than throwing", () => {
    expect(md("**x** <y>")).toBe("<pre>**x** &lt;y&gt;</pre>");
  });
  describe("wide blocks", () => {
    const table = (cols: number, rows: number) => {
      const row = (p: string) => "| " + Array.from({ length: cols }, (_, i) => p + i).join(" | ") + " |";
      return [row("h"), "|" + "---|".repeat(cols), ...Array.from({ length: rows }, (_, r) => row("r" + r + "c"))].join("\n");
    };
    test("a 2-column table is not wrapped", () => {
      const html = parse(table(2, 3));
      expect(html).toContain('<div class="tablewrap"><table>');
      expect(html).not.toContain('class="wide"');
    });
    test("a 4-column table is a .tpanel with a count title bar and CSV button, no row cap", () => {
      const html = parse(table(4, 3));
      expect(html).toContain('<div class="wide tpanel"><div class="thead"><span class="tcount">3 rows</span><button type="button" data-tcsv>Copy as CSV</button></div><div class="tablewrap"><table>');
      expect(html).not.toContain("data-tmore");
      expect(html).not.toContain("tfoot");
      expect(html).not.toContain("capped");
      expect(parse(table(4, 1))).toContain(">1 row</span>");
    });
    test("more than 12 rows is capped behind Show all N rows in the panel footer", () => {
      const html = parse(table(4, 13));
      expect(html).toContain('<div class="wide tpanel capped">');
      expect(html).toContain('<div class="tfoot"><button type="button" data-tmore="13">Show all 13 rows</button></div>');
      expect(html).toContain("13 rows</span>");
    });
    test("a code fence with a line over 80 chars is wide; short lines are not", () => {
      expect(parse("```\n" + "x".repeat(100) + "\n```")).toContain('<div class="wide"><pre>');
      expect(parse("```\nshort\n```")).not.toContain("wide");
    });
    test("a message with only a wide code fence keeps the plain shape (no .seg, no .tpanel)", () => {
      const html = parse("intro\n\n```\n" + "x".repeat(100) + "\n```\n\noutro");
      expect(html).not.toContain("seg");
      expect(html).not.toContain("tpanel");
      expect(html).toContain('<p>intro</p>\n<div class="wide"><pre>');
    });
    test("prose around a wide table is each its own .seg bubble, the panel between", () => {
      const html = parse("before\n\n" + table(4, 2) + "\n\nafter");
      expect(html.startsWith('<div class="seg"><p>before</p>')).toBe(true);
      expect(html.indexOf('<div class="seg"><p>before</p>')).toBeLessThan(html.indexOf('<div class="wide tpanel"'));
      expect(html.indexOf('<div class="seg"><p>after</p>')).toBeGreaterThan(html.indexOf('<div class="wide tpanel"'));
      expect(html.endsWith("after</p>\n</div>")).toBe(true);
    });
    test("blank lines before a wide table emit no empty .seg bubble", () => {
      const html = parse("\n\n" + table(4, 2));
      expect(html).not.toContain('class="seg"');
      expect(html.startsWith('<div class="wide tpanel"')).toBe(true);
    });
    test("a long code fence beside a wide table joins the surrounding .seg", () => {
      const html = parse(table(4, 2) + "\n\n```\n" + "x".repeat(100) + "\n```");
      expect(html).toContain('<div class="seg"><pre>');
      expect(html.match(/class="wide/g)?.length).toBe(1);
    });
    test("short cells are nowrap; long ones are bare", () => {
      const html = parse("| a | b |\n|---|---|\n| What it is | " + "y".repeat(40) + " |\n");
      expect(html).toContain('<td class="nw">What it is</td>');
      expect(html).toContain("<td>" + "y".repeat(40) + "</td>");
    });
  });
  test("markdown with no wide block is byte-identical to plain marked with the same renderer", () => {
    // Mirrors the renderer md.ts configures: what this pins is that lexer -> wrapWide -> parser adds nothing when nothing is wide.
    const plain = new Marked({
      gfm: true,
      breaks: true,
      renderer: {
        html: (html: string) => esc(html),
        link(href: string, _title: string | null | undefined, text: string) {
          return `<a href="${esc(href || "")}" target="_blank" rel="noopener">${text}</a>`;
        },
        tablecell(content: string, flags: { header: boolean; align: "center" | "left" | "right" | null }) {
          const tag = flags.header ? "th" : "td";
          const nw = content.replace(/<[^>]+>/g, "").trim().length <= 24 ? ' class="nw"' : "";
          return `<${tag}${nw}${flags.align ? ` align="${flags.align}"` : ""}>${content}</${tag}>\n`;
        },
        table(header: string, body: string) {
          return `<div class="tablewrap"><table><thead>${header}</thead>${body ? `<tbody>${body}</tbody>` : ""}</table></div>`;
        },
      },
    });
    const fixtures = [
      "Some **prose** with `inline code` and a [link](https://example.com/a?b=1).\nSecond line.",
      "| Name | Value |\n|---|---|\n| a | 1 |\n| b | 2 |\n| c | 3 |\n",
      "```ts\nconst x = 1;\nconsole.log(x);\n```\n",
    ];
    for (const text of fixtures) expect(parse(text)).toBe(plain.parse(text) as string);
  });
  describe("GitHub links", () => {
    test("owner/repo#N links to the pull request, shown as repo#N, with the GitHub mark", () => {
      const html = parse("see fusedio/fused-render#3066 now");
      expect(html).toContain('<a href="https://github.com/fusedio/fused-render/pull/3066" title="fusedio/fused-render#3066" target="_blank" rel="noopener">');
      expect(html.replace(/<[^>]+>/g, "")).toContain("see fused-render#3066 now");
      expect(html).toContain('class="c-link-ico c-link-brand"');
      expect(html).toContain("<svg");
      expect(html).toContain("<path");
      expect(html).not.toContain(">fusedio/fused-render#3066<");
    });
    test("a ref in a table cell links, and one at the start of the text does too", () => {
      expect(parse("a/b#1 and c/d#22")).toContain("pull/22");
      expect(parse("| x | y |\n|---|---|\n| fusedio/fused-render#3025 | z |")).toContain('href="https://github.com/fusedio/fused-render/pull/3025"');
    });
    test("not linked inside code spans, fences, or link text; URLs are not double-linked", () => {
      expect(parse("`fusedio/fused-render#3066`")).not.toContain("<a ");
      expect(parse("```\nfusedio/fused-render#3066\n```")).not.toContain("<a ");
      const inLink = parse("[a/b#1](https://example.com/x)");
      expect(inLink.match(/<a /g)?.length).toBe(1);
      const url = parse("go http://x.com/a/b#1 ok");
      expect(url.match(/<a /g)?.length).toBe(1);
      expect(url).toContain('href="http://x.com/a/b#1"');
      expect(url).not.toContain("github.com");
      expect(parse("path /usr/a/b#1 and x:a/b#1")).not.toContain("<a ");
    });
    test("a github.com markdown link gets the icon; other hosts render as before", () => {
      const gh = parse("[pr](https://github.com/fusedio/fused-render/pull/1)");
      expect(gh).toContain('class="c-link-lead"');
      expect(gh).toContain("c-link-brand");
      const other = parse("[site](https://example.com/a)");
      expect(other).toBe('<p><a href="https://example.com/a" target="_blank" rel="noopener">site</a></p>\n');
      expect(parse("[x](https://notgithub.com/a)")).not.toContain("c-link-ico");
    });
  });
});
