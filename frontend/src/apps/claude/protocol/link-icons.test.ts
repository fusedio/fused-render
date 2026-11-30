import { beforeEach, describe, expect, test } from "bun:test";

import { faviconHtml, fileIconToken, localLinkIconHtml, markHostFailed, resetFailedHosts } from "./link-icons";

describe("fileIconToken", () => {
  test.each([
    ["/a/b.json", "data"],
    ["/a/b.YAML", "data"],
    ["/a/b.tsx", "js"],
    ["/a/b.py", "py"],
    ["/a/b.ipynb", "py"],
    ["/a/b.md", "doc"],
    ["/a/b.html", "web"],
    ["/a/b.png", "img"],
    ["/a/b.parquet", "sheet"],
    ["/a/b.pdf", "pdf"],
    ["/a/b.tar", "zip"],
    ["/a/dir/", "folder"],
    ["/a/b.weird", "file"],
    ["/a/Makefile", "file"],
  ])("%s -> %s", (p, tok) => {
    expect<string>(fileIconToken(p)).toBe(tok);
  });
});

describe("localLinkIconHtml", () => {
  test("a span with the token class and an inline svg, hidden from AT", () => {
    const h = localLinkIconHtml("/x/a.json");
    expect(h).toStartWith('<span class="c-link-ico c-ft-data" aria-hidden="true"><svg');
    expect(h).toContain("</svg></span>");
    expect(h).not.toContain('key="');
  });
});

describe("faviconHtml", () => {
  beforeEach(resetFailedHosts);
  test("an img from the site's own /favicon.ico, no third party", () => {
    const h = faviconHtml("https://example.com/a/b?q=1");
    expect(h).toContain('src="https://example.com/favicon.ico"');
    expect(h).toContain('data-host="example.com"');
    expect(h).toContain('referrerpolicy="no-referrer"');
    expect(h).toContain('loading="lazy"');
    expect(h).not.toContain("onerror");
  });
  test("a host that failed renders the globe directly", () => {
    markHostFailed("example.com");
    expect(faviconHtml("https://example.com/")).toStartWith('<span class="c-link-ico c-link-globe"');
  });
  test("code hosts draw their own brand mark, not a favicon", () => {
    for (const u of ["https://github.com/a/b", "https://gist.github.com/x", "https://raw.githubusercontent.com/a/b/c", "https://gitlab.com/a"]) {
      const h = faviconHtml(u);
      expect(h).toStartWith('<span class="c-link-ico c-link-brand"');
      expect(h).not.toContain("favicon.ico");
    }
    expect(faviconHtml("https://github.com/a")).toContain('fill="currentColor"');
  });
  test("non-http and unparsable hrefs get nothing", () => {
    expect(faviconHtml("mailto:a@b.c")).toBe("");
    expect(faviconHtml("#frag")).toBe("");
    expect(faviconHtml("")).toBe("");
  });
});

describe("through the marked link renderer", () => {
  test("local and external links wear their icons; the text follows", async () => {
    const { parseMarkdownStage } = await import("./markdown");
    const local = parseMarkdownStage("[a](/Users/x/a.json)");
    expect(local).toContain('<span class="c-link-ico c-ft-data"');
    expect(local.indexOf("c-link-ico")).toBeLessThan(local.indexOf("a</span></a>"));
    expect(parseMarkdownStage("[s](https://example.com/p)")).toContain('class="c-link-ico c-link-fav"');
    expect(parseMarkdownStage("[m](mailto:a@b.c)")).not.toContain("c-link-ico");
  });
});

describe("the favicon outranks the generic reply-image rule", () => {
  test("the icon rule names img.c-link-ico in every markdown surface, inline", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const css = readFileSync(join(import.meta.dir, "../styles/chat.css"), "utf8");
    const at = css.indexOf(".chat-root .assistant .seg-text img.c-link-ico,");
    expect(at).toBeGreaterThan(-1);
    const rule = css.slice(at, css.indexOf("}", at));
    for (const sel of [".seg-text img.c-link-ico", ".perm .plan-body img.c-link-ico", ".user-md img.c-link-ico"])
      expect(rule).toContain(sel);
    for (const decl of ["display: inline-block", "margin: 0 .25em 0 0", "max-width: none", "border: 0"])
      expect(rule).toContain(decl);
  });
});
