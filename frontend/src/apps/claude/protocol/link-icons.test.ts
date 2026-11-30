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
    expect(local.indexOf("c-link-ico")).toBeLessThan(local.indexOf(">a</a>"));
    expect(parseMarkdownStage("[s](https://example.com/p)")).toContain('class="c-link-ico c-link-fav"');
    expect(parseMarkdownStage("[m](mailto:a@b.c)")).not.toContain("c-link-ico");
  });
});
