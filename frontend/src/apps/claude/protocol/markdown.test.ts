// THE ONE MARKDOWN FUNNEL, and the two things about it the user reported (#14
// "markdown tables not rendered", #16 "HTML in assistant text sometimes renders
// as a code block, sometimes as text — inconsistent across the cards wall, Peek
// and chat"). Both are properties of the funnel alone, which is why they are
// tested here rather than through three mounted hosts.
//
// THE ASSERTIONS RUN AGAINST THE `marked` STAGE, deliberately, and reach it
// through `parseMarkdownStage`, the exact parser the chat uses. It is the
// module's OWN `Marked` instance: configuring the shared `marked` singleton let
// bots/lib/md.ts overwrite this config whenever both files ran in one process. The DOMPurify stage cannot run in bun (no DOM — `renderMd` takes
// its documented `<pre>` fallback), and it is not what either report is about:
// sanitizing is a security boundary, and these two are about what the reader
// sees. `renderMd`'s own fallback is covered at the bottom.
import { expect, test } from "bun:test";
import { parseMarkdownStage, renderMd, shellRunText } from "./markdown";

const md = parseMarkdownStage;

test("a GFM table parses into a real table (#14)", () => {
  const html = md("| file | lines |\n| --- | --- |\n| a.ts | 12 |\n");
  expect(html).toContain("<table>");
  expect(html).toContain("<th>file</th>");
  expect(html).toContain("<td>a.ts</td>");
});

test("`breaks: true` does not break a table: a lone newline is still a <br> (#14)", () => {
  // The pairing worth pinning: GFM tables are a BLOCK rule and single-newline
  // line breaks are an INLINE one, and turning the second on must not eat the
  // first. This is the config that shipped; it is the CSS that was missing.
  expect(md("| a |\n| --- |\n| 1 |\n")).toContain("<table>");
  expect(md("one\ntwo\n")).toContain("<br>");
});

// ── the raw-HTML rule (#16) ────────────────────────────────────────────────
// Model-authored markup is SHOWN, never rendered. Before this it came out three
// different ways depending on how the model happened to indent it, so one reply
// looked like three different messages across the three hosts.

test("a raw block tag comes out as text, not as an element", () => {
  const html = md("here it is: <div>hi</div>\n");
  expect(html).toContain("&lt;div&gt;hi&lt;/div&gt;");
  expect(html).not.toContain("<div>");
});

test("a raw <img> is text too — it never becomes a request or an onerror", () => {
  const html = md('an <img src="x.png" onerror="boom()"> tag\n');
  expect(html).not.toContain("<img");
  expect(html).toContain("&lt;img");
});

test("the fenced, indented and inline cases now AGREE — which is the report", () => {
  for (const source of ["<div>hi</div>\n", "```\n<div>hi</div>\n```\n", "    <div>hi</div>\n"]) {
    const html = md(source);
    expect(html).toContain("&lt;div&gt;hi&lt;/div&gt;");
    expect(html).not.toContain("<div>");
  }
});

test("a bare <br> is a line break, not text — in a table cell and mid-line", () => {
  const cell = md("| a |\n| --- |\n| one<br>two |\n");
  expect(cell).toContain("one<br>two");
  expect(cell).not.toContain("&lt;br");
  expect(md("one<br/>two and <BR />three\n")).not.toContain("&lt;");
});

test("a paragraph that is only <br> disappears instead of printing the tag", () => {
  const html = md("first paragraph\n\n<br>\n\nsecond paragraph\n");
  expect(html).not.toContain("&lt;br");
  expect(html).not.toContain("<br>");
});

test("a <br> with attributes, or inside code, is still text", () => {
  expect(md('a <br class="x"> b\n')).toContain("&lt;br class");
  expect(md("use `<br>` here\n")).toContain("&lt;br&gt;");
});

test("markdown's OWN markup is untouched: the rule is about the model's input", () => {
  const html = md("**bold** and `code` and [a](https://x.test)\n");
  expect(html).toContain("<strong>bold</strong>");
  expect(html).toContain("<code>code</code>");
  expect(html).toContain('href="https://x.test"');
  // The link renderer's own attributes, which the sanitizer's ADD_ATTR keeps.
  expect(html).toContain('rel="noopener noreferrer"');
});

test("headings, nested lists and a blockquote come out as real elements (#15)", () => {
  const html = md("# One\n\n- a\n  - b\n\n> quoted\n\n---\n");
  expect(html).toContain("<h1>One</h1>");
  // A nested list is a `<ul>` INSIDE an `<li>` — the shape the CSS indents.
  expect(html).toMatch(/<li>a[\s\S]*<ul>[\s\S]*<li>b<\/li>/);
  expect(html).toContain("<blockquote>");
  expect(html).toContain("<hr>");
});

test("a lone `~` is text: `~105 MB … (~4 M rows)` is not struck through (2026-11-08)", () => {
  // marked's GFM `del` takes `~x~` as well as `~~x~~`, and two approximate
  // sizes in one line made a strikethrough with the tildes eaten.
  const html = md("a ~105 MB raw file (~4 M rows), ~2x the Arrow size\n");
  expect(html).not.toContain("<del>");
  expect(html).toContain("~105 MB raw file (~4 M rows), ~2x");
});

test("`~~` still strikes through, and never across a line break", () => {
  expect(md("keep ~~drop this~~ keep\n")).toContain("<del>drop this</del>");
  // An unclosed `~~` must not pair with one lines below (2026-11-08, second test).
  const html = md("~~gone\ngone~\ngone~~\n~gone~\n~~gone~~\n");
  expect(html).not.toContain("<del>gone<br>");
  expect(html).toContain("~~gone<br>gone~<br>gone~~<br>~gone~<br><del>gone</del>");
});

test("an unclosed fence mid-stream is closed rather than swallowing the tail", () => {
  // Through `renderMd`, since the fence repair is its own step. With no DOM the
  // sanitizer stage falls back to a `<pre>` of escaped text, and the point here
  // is only that the tail is still IN it rather than lost.
  expect(renderMd("before\n```js\nconst a = 1;")).toContain("const a = 1;");
});

// ── shellRunText: the fence "run" button's language/prompt logic ───────────

test("a shell fence's run text is the block with trailing whitespace stripped, for bash/sh/shell/zsh", () => {
  for (const lang of ["bash", "sh", "shell", "zsh"]) {
    expect(shellRunText(lang, "cd foo\n./build.sh\n")).toBe("cd foo\n./build.sh");
  }
});

test("a shell fence's run text matches its language case-insensitively", () => {
  expect(shellRunText("Bash", "ls\n")).toBe("ls");
  expect(shellRunText("Console", "$ ls\n")).toBe("ls");
});

test("a console fence keeps only the prompted lines, `$ ` stripped", () => {
  const block = "$ npm install\nadded 3 packages\n$ npm run build\n";
  expect(shellRunText("console", block)).toBe("npm install\nnpm run build");
});

test("a console fence with no `$ ` line at all is not runnable", () => {
  expect(shellRunText("console", "added 3 packages\n")).toBeNull();
});

test("a non-shell language never gets a run text", () => {
  expect(shellRunText("python", "print('hi')\n")).toBeNull();
  expect(shellRunText(undefined, "some text\n")).toBeNull();
});

test("a blank or whitespace-only block is not runnable", () => {
  expect(shellRunText("bash", "   \n")).toBeNull();
});

test("a link to a local file points at the viewer and carries the path (chat links outside the canvas)", () => {
  const html = md("see [the spec](/Users/u/.claude/skills/fused-udf-spec/SKILL.md)\n");
  expect(html).toContain('href="/render?path=%2FUsers%2Fu%2F.claude%2Fskills%2Ffused-udf-spec%2FSKILL.md"');
  expect(html).toContain('data-path="/Users/u/.claude/skills/fused-udf-spec/SKILL.md"');
  expect(html).toContain('rel="noopener noreferrer"');
  expect(html).toContain("</span>t</span>he spec</a>");
});

test("file:// and ~/ links are local too; a space survives the round trip", () => {
  const file = md("[a](file:///Users/u/a%20b.md)\n");
  expect(file).toContain('href="/render?path=%2FUsers%2Fu%2Fa%20b.md"');
  expect(file).toContain('data-path="/Users/u/a b.md"');
  const home = md("[n](~/notes/x.md)\n");
  expect(home).toContain('data-path="~/notes/x.md"');
});

test("a web link is still a plain web link, and a quote in a path cannot escape the attribute", () => {
  const web = md("[x](https://x.test/a.md)\n");
  expect(web).toContain('href="https://x.test/a.md"');
  expect(web).not.toContain("data-path");
  const quoted = md('[q](</p/a"b.md>)\n');
  expect(quoted).not.toMatch(/data-path="[^"]*"[^ >]/);
  expect(quoted).toContain("&quot;");
});


test("a link whose text is a URL gets c-link-url and keeps the icon glued to the first char", () => {
  const h = parseMarkdownStage("see (https://example.com/a/very/long/path)");
  expect(h).toContain('class="c-link-url"');
  expect(h).toMatch(/<span class="c-link-lead"><img [^>]*>https:\/\/<\/span>example\.com/);
});

test("a prose-labelled link does not get c-link-url", () => {
  const h = parseMarkdownStage("[the docs](https://example.com/docs)");
  expect(h).not.toContain("c-link-url");
  expect(h).toContain("c-link-lead");
});

test("a link to a canvas comment thread opens in the app, not the file preview or a new tab", () => {
  const html = md("[the map thread](/canvases/prod/Wildfire?comment=thr_1)\n");
  expect(html).toContain('href="/canvases/prod/Wildfire?comment=thr_1"');
  expect(html).toContain('data-app-route="/canvases/prod/Wildfire?comment=thr_1"');
  expect(html).not.toContain("data-path");
  expect(html).not.toContain('target="_blank"');
  expect(html).toContain(">the map thread</a>");
});
