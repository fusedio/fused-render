import { expect, test } from "bun:test";

import { linkifyEnabled, linkifyPaths, type LinkTarget, type ProseText } from "./linkifyPaths";

function code(text: string, inPre = false) {
  const classes = new Set<string>();
  const attrs: Record<string, string> = {};
  const el: LinkTarget & { classes: Set<string>; attrs: Record<string, string> } = {
    textContent: text,
    closest: (sel: string) => (sel === "pre" && inPre ? {} : null),
    classList: { add: (c: string) => void classes.add(c), remove: (c: string) => void classes.delete(c) },
    removeAttribute: (k: string) => void delete attrs[k],
    setAttribute: (k: string, v: string) => void (attrs[k] = v),
    classes,
    attrs,
  };
  return el;
}

const rootOf = (els: LinkTarget[], anchors: LinkTarget[] = []) => ({
  querySelectorAll: (sel: string) => (sel === "code" ? els : sel === "a[href]" ? anchors : []),
});

test("an existing path gets the link class, role, tabindex and resolved data-path", async () => {
  const el = code("src/a.ts:12");
  const asked: string[] = [];
  const n = await linkifyPaths(rootOf([el]), {
    cwd: "/w",
    stat: async (p) => (asked.push(p), "file" as const),
  });
  expect(n).toBe(1);
  expect(asked).toEqual(["/w/src/a.ts"]);
  expect(el.classes.has("c-path-link")).toBe(true);
  expect(el.attrs.role).toBe("button");
  expect(el.attrs.tabindex).toBe("0");
  expect(el.attrs["data-path"]).toBe("/w/src/a.ts");
});

test("a path that does not exist, plain words, and code inside pre are left alone", async () => {
  const gone = code("src/missing.ts");
  const word = code("foo");
  const fenced = code("src/a.ts", true);
  const stat = async (p: string) => (p !== "/w/src/missing.ts" ? ("file" as const) : ("missing" as const));
  await linkifyPaths(rootOf([gone, word, fenced]), { cwd: "/w", stat });
  expect(gone.classes.size).toBe(0);
  expect(word.classes.size).toBe(0);
  expect(fenced.classes.size).toBe(0);
});

test("dedupes stats and caps the number of distinct paths", async () => {
  const els = [code("a.ts"), code("a.ts"), ...Array.from({ length: 40 }, (_, i) => code(`f${i}.ts`))];
  const asked: string[] = [];
  await linkifyPaths(rootOf(els), { stat: async (p) => (asked.push(p), "file" as const) });
  expect(asked.filter((p) => p === "a.ts").length).toBe(1);
  expect(asked.length).toBe(30);
});

test("a stale tree is not marked", async () => {
  const el = code("a.ts");
  await linkifyPaths(rootOf([el]), { stat: async () => "file" as const, live: () => false });
  expect(el.classes.size).toBe(0);
});

test("the inert variant, a streaming tail, and a chat with no opener never linkify", () => {
  expect(linkifyEnabled({ links: true, enhance: true, hasOpener: true })).toBe(true);
  expect(linkifyEnabled({ links: false, enhance: true, hasOpener: true })).toBe(false);
  expect(linkifyEnabled({ links: true, enhance: false, hasOpener: true })).toBe(false);
  expect(linkifyEnabled({ links: true, enhance: true, hasOpener: false })).toBe(false);
});

test("~/ paths stat and link at the absolute home path; without a home they are left alone", async () => {
  const el = code("~/Documents/r.html");
  const asked: string[] = [];
  const n = await linkifyPaths(rootOf([el]), {
    cwd: "/w",
    home: "/home/u",
    stat: async (p) => (asked.push(p), "file" as const),
  });
  expect(n).toBe(1);
  expect(asked).toEqual(["/home/u/Documents/r.html"]);
  expect(el.attrs["data-path"]).toBe("/home/u/Documents/r.html");

  const lone = code("~/Documents/r.html");
  const none: string[] = [];
  expect(await linkifyPaths(rootOf([lone]), { cwd: "/w", stat: async (p) => (none.push(p), "file" as const) })).toBe(0);
  expect(none).toEqual([]);
});

test("a ~ that is not a leading ~/ is never linked", async () => {
  const els = [code("~"), code("a~b.ts"), code("~user/x.ts"), code("echo ~/x.ts")];
  const asked: string[] = [];
  const n = await linkifyPaths(rootOf(els), { cwd: "/w", home: "/h", stat: async (p) => (asked.push(p), "file" as const) });
  expect(n).toBe(0);
  expect(asked).toEqual([]);
});

// A tiny tree: bun has no DOM here, so this models just what the prose pass uses.
class FEl {
  className = "";
  attrs: Record<string, string> = {};
  kids: (FEl | FText)[] = [];
  parentNode: FEl | null = null;
  ownerDocument = { createElement: (tag: string) => new FEl(tag) };
  classList = { contains: (c: string) => this.className.split(" ").includes(c) };
  constructor(public tagName: string) {}
  setAttribute(k: string, v: string) {
    this.attrs[k] = v;
  }
  appendChild(c: FEl | FText) {
    c.parentNode = this;
    this.kids.push(c);
    return c;
  }
  replaceChild(next: FEl, old: FText) {
    this.kids[this.kids.indexOf(old)] = next;
    next.parentNode = this;
    old.parentNode = null;
  }
}
class FText {
  parentNode: FEl | null = null;
  constructor(public data: string) {}
  get nextSibling() {
    const kids = this.parentNode?.kids ?? [];
    const n = kids[kids.indexOf(this) + 1];
    return n instanceof FEl ? { nodeType: 1, tagName: n.tagName } : n ? { nodeType: 3 } : null;
  }
  splitText(offset: number): FText {
    const tail = new FText(this.data.slice(offset));
    this.data = this.data.slice(0, offset);
    const p = this.parentNode!;
    tail.parentNode = p;
    p.kids.splice(p.kids.indexOf(this) + 1, 0, tail);
    return tail;
  }
}
function el(tag: string, ...kids: (FEl | string)[]): FEl {
  const e = new FEl(tag);
  for (const k of kids) e.appendChild(typeof k === "string" ? new FText(k) : k);
  return e;
}
function textsOf(e: FEl): FText[] {
  return e.kids.flatMap((k) => (k instanceof FText ? [k] : textsOf(k)));
}
function proseRoot(e: FEl, codes: LinkTarget[] = []) {
  return { querySelectorAll: () => codes, textNodes: () => textsOf(e) as unknown as ProseText[] };
}
const render = (e: FEl): string =>
  e.kids.map((k) => (k instanceof FText ? k.data : `[${k.tagName}${k.className ? "." + k.className : ""}:${render(k)}]`)).join("");

const REPORT = "/private/tmp/x/scratchpad/REPORT.md";

test("prose: a bare absolute path is wrapped in a span, trailing period stays outside", async () => {
  const p = el("p", `The full write-up is at ${REPORT}. The substance:`);
  const n = await linkifyPaths(proseRoot(p), { stat: async () => "file" as const });
  expect(n).toBe(1);
  expect(render(p)).toBe(`The full write-up is at [span.c-path-link:${REPORT}]. The substance:`);
  const span = p.kids[1] as FEl;
  expect(span.attrs["data-path"]).toBe(REPORT);
  expect(span.attrs.role).toBe("button");
  expect(span.attrs.tabindex).toBe("0");
});

test("prose: two paths in one text node are both wrapped", async () => {
  const p = el("p", "a /w/a.md and /w/b.md.");
  const n = await linkifyPaths(proseRoot(p), { stat: async () => "file" as const });
  expect(n).toBe(2);
  expect(render(p)).toBe("a [span.c-path-link:/w/a.md] and [span.c-path-link:/w/b.md].");
});

test("prose: an absolute path to a missing file is still linked", async () => {
  const p = el("p", `at ${REPORT}.`);
  expect(await linkifyPaths(proseRoot(p), { stat: async () => "missing" as const })).toBe(1);
  expect(render(p)).toBe(`at [span.c-path-link:${REPORT}].`);
});

test("prose: text inside pre, code and a link is not wrapped", async () => {
  const root = el("div", el("pre", "/w/a.md"), el("code", "/w/b.md"), el("a", "/w/c.md"), el("p", "x /w/d.md"));
  const asked: string[] = [];
  const n = await linkifyPaths(proseRoot(root), { stat: async (p) => (asked.push(p), "file" as const) });
  expect(n).toBe(1);
  expect(asked).toEqual(["/w/d.md"]);
});

test("prose: the same path in a code and in prose costs one stat", async () => {
  const c = code("/w/a.md");
  const p = el("p", "also /w/a.md here");
  const asked: string[] = [];
  const n = await linkifyPaths(proseRoot(p, [c]), { stat: async (x) => (asked.push(x), "file" as const) });
  expect(asked).toEqual(["/w/a.md"]);
  expect(n).toBe(2);
  expect(c.classes.has("c-path-link")).toBe(true);
});

test("prose: ~/ needs a known home", async () => {
  const p = el("p", "see ~/n/a.md");
  expect(await linkifyPaths(proseRoot(p), { stat: async () => "file" as const })).toBe(0);
  expect(await linkifyPaths(proseRoot(p), { home: "/h", stat: async () => "file" as const })).toBe(1);
  expect((p.kids[1] as FEl).attrs["data-path"]).toBe("/h/n/a.md");
});

test("prose: the path cap counts distinct files, not code plus prose", async () => {
  const names = Array.from({ length: 15 }, (_, i) => `/w/f${i}.md`);
  const codes = names.map((n) => code(n));
  const p = el("p", `${names.join(" and ")} and /w/extra.md`);
  const asked: string[] = [];
  const n = await linkifyPaths(proseRoot(p, codes), { stat: async (x) => (asked.push(x), "file" as const) });
  expect(asked).toContain("/w/extra.md");
  expect(asked.length).toBe(16);
  expect(n).toBe(15 + 16);
  expect(render(p)).toContain("[span.c-path-link:/w/extra.md]");
});

test("prose: a path that stats as a directory is linked, then unlinked", async () => {
  const p = el("p", "see /w/dir/sub now");
  const pending = linkifyPaths(proseRoot(p), { stat: async () => "dir" as const });
  expect(render(p)).toBe("see [span.c-path-link:/w/dir/sub] now");
  expect(await pending).toBe(0);
  expect(render(p)).toBe("see /w/dir/sub now");
});

test("marking happens before the stat resolves", async () => {
  const never = () => new Promise<"file">(() => {});
  const p = el("p", "see /w/a/b.md now");
  const c = code("/w/c/d.md");
  const rel = code("ui/Foo.tsx");
  void linkifyPaths(proseRoot(p, [c, rel]), { cwd: "/w", stat: never });
  expect(render(p)).toBe("see [span.c-path-link:/w/a/b.md] now");
  expect(c.classes.has("c-path-link")).toBe(true);
  expect(c.attrs["data-path"]).toBe("/w/c/d.md");
  expect(rel.classes.size).toBe(0);
});

test("inline code: an absolute path is linked whether or not it exists; a directory is unlinked", async () => {
  const gone = code("/w/new/out.html");
  expect(await linkifyPaths(rootOf([gone]), { stat: async () => "missing" as const })).toBe(1);
  expect(gone.attrs["data-path"]).toBe("/w/new/out.html");
  const dir = code("/w/some/dir");
  expect(await linkifyPaths(rootOf([dir]), { stat: async () => "dir" as const })).toBe(0);
  expect(dir.classes.size).toBe(0);
  expect(dir.attrs).toEqual({});
});

test("inline code: a relative guess that does not exist stays plain; a single-segment absolute path is a guess too", async () => {
  const rel = code("ui/Foo.tsx");
  const top = code("/tmp");
  expect(await linkifyPaths(rootOf([rel, top]), { cwd: "/w", stat: async () => "missing" as const })).toBe(0);
  expect(rel.classes.size).toBe(0);
  expect(top.classes.size).toBe(0);
});

test("~/x/y without a home is not linked, in code or prose", async () => {
  const c = code("~/x/y");
  const p = el("p", "see ~/x/y now");
  expect(await linkifyPaths(proseRoot(p, [c]), { stat: async () => "missing" as const })).toBe(0);
  expect(c.classes.size).toBe(0);
  expect(render(p)).toBe("see ~/x/y now");
});

// ---- S3 addresses: linked only when the (injected) index check confirms them ----

const S3_FILE = "s3://demo-bucket/out/raw.parquet";
const S3_DIR = "s3://demo-bucket/census/";
function indexed(known: Record<string, boolean>) {
  const asked: string[] = [];
  const remote = async (url: string) => {
    asked.push(url);
    if (!(url in known)) return null;
    const isDir = known[url]!;
    return { url: isDir && !url.endsWith("/") ? url + "/" : url, isDir };
  };
  return { asked, remote };
}

test("s3: inline code the index holds gets the link class and its address; a folder says so", async () => {
  const file = code(S3_FILE);
  const dir = code("s3://demo-bucket/census");
  const gone = code("s3://demo-bucket/nope.csv");
  const fenced = code(S3_FILE, true);
  const { remote } = indexed({ [S3_FILE]: false, "s3://demo-bucket/census": true });
  const n = await linkifyPaths(rootOf([file, dir, gone, fenced]), { remote, stat: async () => "file" as const });
  expect(n).toBe(2);
  expect(file.classes.has("c-path-link")).toBe(true);
  expect(file.attrs).toEqual({ role: "button", tabindex: "0", "data-s3": S3_FILE });
  expect(dir.attrs["data-s3"]).toBe(S3_DIR);
  expect(dir.attrs["data-s3-dir"]).toBe("1");
  expect(gone.classes.size).toBe(0);
  expect(fenced.classes.size).toBe(0);
});

test("s3 prose: the longest confirmed candidate is linked, trailing punctuation stays outside", async () => {
  const p = el("p", `Saved to ${S3_FILE}. It has 3 rows.`);
  const { asked, remote } = indexed({ [S3_FILE]: false });
  const n = await linkifyPaths(proseRoot(p), { remote });
  expect(n).toBe(1);
  expect(asked.length).toBe(4);
  expect(render(p)).toBe(`Saved to [span.c-path-link:${S3_FILE}]. It has 3 rows.`);
  expect((p.kids[1] as FEl).attrs["data-s3"]).toBe(S3_FILE);
});

test("s3 prose: a key with spaces is linked whole when the index holds it", async () => {
  const key = "s3://demo-bucket/my data (1).csv";
  const p = el("p", `open ${key}, then close`);
  const { remote } = indexed({ [key]: false, "s3://demo-bucket/my": false });
  await linkifyPaths(proseRoot(p), { remote });
  expect(render(p)).toBe(`open [span.c-path-link:${key}], then close`);
});

test("s3 prose: an address the index does not hold stays plain text", async () => {
  const p = el("p", "see s3://demo-bucket/nope.csv now");
  const { remote } = indexed({});
  expect(await linkifyPaths(proseRoot(p), { remote })).toBe(0);
  expect(render(p)).toBe("see s3://demo-bucket/nope.csv now");
});

test("s3 prose: an address glued to an inline element is left alone; a line break is an end", async () => {
  const glued = el("p", "at s3://demo-bucket/", el("em", "x"), "y.csv");
  const { remote } = indexed({ "s3://demo-bucket/": true });
  expect(await linkifyPaths(proseRoot(glued), { remote })).toBe(0);
  const br = el("p", "at s3://demo-bucket/", el("br"), "next");
  expect(await linkifyPaths(proseRoot(br), { remote })).toBe(1);
});

test("s3: local: false never stats a local path; no s3:// never asks the index", async () => {
  const p = el("p", `see /w/a.md and ${S3_FILE}`);
  const stats: string[] = [];
  const { remote } = indexed({ [S3_FILE]: false });
  const n = await linkifyPaths(proseRoot(p, [code("/w/b.md")]), {
    local: false,
    remote,
    stat: async (x) => (stats.push(x), "file" as const),
  });
  expect(n).toBe(1);
  expect(stats).toEqual([]);
  const plain = indexed({});
  await linkifyPaths(proseRoot(el("p", "x /w/a.md")), { remote: plain.remote, stat: async () => "file" as const });
  expect(plain.asked).toEqual([]);
});

test("s3: a local path inside a longer confirmed S3 key is not wrapped twice", async () => {
  const key = "s3://demo-bucket/x /w/a.md";
  const p = el("p", `got ${key} here`);
  const { remote } = indexed({ [key]: false });
  await linkifyPaths(proseRoot(p), { remote, stat: async () => "file" as const });
  expect(render(p)).toBe(`got [span.c-path-link:${key}] here`);
});

test("s3: a markdown link to an address the index holds now points at the explorer", async () => {
  const attrs: Record<string, string> = { href: "s3://demo-bucket/census" };
  const a: LinkTarget = {
    textContent: "census",
    closest: (sel: string) => (sel === "a" ? a : null),
    classList: { add: () => {}, remove: () => {} },
    removeAttribute: () => {},
    setAttribute: (k, v) => void (attrs[k] = v),
    getAttribute: (k) => attrs[k] ?? null,
  };
  const { remote } = indexed({ "s3://demo-bucket/census": true });
  expect(await linkifyPaths(rootOf([], [a]), { remote })).toBe(1);
  expect(attrs["data-s3"]).toBe(S3_DIR);
  expect(attrs["data-s3-dir"]).toBe("1");
  expect(attrs.href).toBe("/explorer/view/s3%3A/demo-bucket/census");
});

test("s3: a markdown link's percent-encoded href is checked decoded too; unknown links are left alone", async () => {
  const anchor = (href: string) => {
    const attrs: Record<string, string> = { href };
    const a: LinkTarget = {
      textContent: "x",
      closest: (sel: string) => (sel === "a" ? a : null),
      classList: { add: () => {}, remove: () => {} },
      removeAttribute: () => {},
      setAttribute: (k, v) => void (attrs[k] = v),
      getAttribute: (k) => attrs[k] ?? null,
    };
    return { a, attrs };
  };
  const enc = anchor("s3://demo-bucket/my%20file.csv");
  const gone = anchor("s3://demo-bucket/nope.csv");
  const web = anchor("https://example.com/x");
  const { asked, remote } = indexed({ "s3://demo-bucket/my file.csv": false });
  expect(await linkifyPaths(rootOf([], [enc.a, gone.a, web.a]), { remote })).toBe(1);
  expect(enc.attrs["data-s3"]).toBe("s3://demo-bucket/my file.csv");
  expect(gone.attrs).toEqual({ href: "s3://demo-bucket/nope.csv" });
  expect(web.attrs).toEqual({ href: "https://example.com/x" });
  expect(asked.sort()).toEqual(["s3://demo-bucket/my file.csv", "s3://demo-bucket/my%20file.csv", "s3://demo-bucket/nope.csv"]);
});
