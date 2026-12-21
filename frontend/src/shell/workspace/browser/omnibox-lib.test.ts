// The address field's suggestions, the pure half (SPEC §58 BT-14, D1740): what
// fills in, what row 1 is (what Enter does), how rows rank and merge, and the
// field's selection.
import { describe, expect, test } from "bun:test";
import {
  carryOver,
  destOf,
  dropStale,
  FRECENCY_CAP,
  frecency,
  goRow,
  inlineAllowed,
  inlineFill,
  learnableText,
  learnTarget,
  looksLikePath,
  mergeAsync,
  mergeLanded,
  nameTier,
  quality,
  OMNI_IDLE,
  omniReducer,
  rankLocal,
  recencyBucket,
  rowMatches,
  searchRow,
  shownText,
  stripUrl,
  urlTier,
  zeroRows,
  type OmniPlace,
  type OmniRow,
  type OmniShortcut,
  type OmniSources,
  type OmniTab,
  type OmniVisit,
} from "./omnibox-lib";

const NOW = 1_800_000_000;
const DAY = 86400;

const visit = (url: string, o: { title?: string; count?: number; typed?: number; ageDays?: number } = {}): OmniVisit => ({
  url,
  title: o.title ?? "",
  count: o.count ?? 1,
  typed: o.typed ?? 0,
  last: NOW - (o.ageDays ?? 0) * DAY,
});

const src = (o: Partial<OmniSources> = {}): OmniSources => ({ visits: [], shortcuts: [], tabs: [], places: [], ...o });

const place = (name: string, at: number | null): OmniPlace => ({
  kind: "app",
  href: "/explorer/view/Users/me/Fused/local/" + name + "/index.html",
  name,
  sub: "~/Fused/local/" + name,
  path: "/Users/me/Fused/local/" + name,
  icon: { page: "app", src: null },
  at,
});

const row = (kind: OmniRow["kind"], href: string, name = href): OmniRow => ({
  key: kind + ":" + href,
  kind,
  href,
  dest: destOf(kind, href),
  name,
  sub: "",
  fill: name,
  icon: { glyph: "web" },
  canForget: false,
  learn: null,
  score: 0,
});

const GITHUB_DEEP = visit("https://github.com/foo/bar", { title: "Bar", count: 3 });

describe("the url's forms", () => {
  test("stripped: no scheme, no www, no lone slash, never credentials", () => {
    expect(stripUrl("https://www.github.com/")).toBe("github.com");
    expect(stripUrl("https://user:pw@evil.example/a")).toBe("evil.example/a");
    expect(stripUrl("http://localhost:3000/x?y=1")).toBe("localhost:3000/x?y=1");
  });

  test("one destination per page, however it is spelled", () => {
    expect(destOf("url", "https://GitHub.com")).toBe(destOf("go", "https://github.com/"));
    expect(destOf("app", "/apps/x")).not.toBe(destOf("url", "https://x.com/"));
  });

  test("a typed path, and what is not one", () => {
    expect(looksLikePath("/Users/me/x")).toBe(true);
    expect(looksLikePath("~/notes.md")).toBe(true);
    expect(looksLikePath("file:///tmp/a")).toBe(true);
    expect(looksLikePath("github.com/x")).toBe(false);
    expect(looksLikePath("notes")).toBe(false);
  });

  test("a shortcut is learned for 1 to 64 characters", () => {
    expect(learnableText("")).toBe(false);
    expect(learnableText("   ")).toBe(false);
    expect(learnableText("a".repeat(64))).toBe(true);
    expect(learnableText("a".repeat(65))).toBe(false);
  });
});

describe("frecency", () => {
  test("the recency buckets", () => {
    expect(recencyBucket(NOW, NOW)).toBe(100);
    expect(recencyBucket(NOW - 4 * DAY, NOW)).toBe(100);
    expect(recencyBucket(NOW - 5 * DAY, NOW)).toBe(70);
    expect(recencyBucket(NOW - 14 * DAY, NOW)).toBe(70);
    expect(recencyBucket(NOW - 15 * DAY, NOW)).toBe(50);
    expect(recencyBucket(NOW - 31 * DAY, NOW)).toBe(50);
    expect(recencyBucket(NOW - 60 * DAY, NOW)).toBe(30);
    expect(recencyBucket(NOW - 91 * DAY, NOW)).toBe(10);
  });

  test("recency × (visits + 2 × typed), capped", () => {
    expect(frecency({ count: 3, typed: 1, last: NOW }, NOW)).toBe(500);
    expect(frecency({ count: 3, typed: 1, last: NOW - 100 * DAY }, NOW)).toBe(50);
    expect(frecency({ count: 1000, typed: 0, last: NOW }, NOW)).toBe(FRECENCY_CAP);
  });
});

describe("match tiers", () => {
  test("a url: host prefix > host label > path or title word > anywhere", () => {
    expect(urlTier("exa", "https://example.com/", "")).toBe(4);
    expect(urlTier("exa", "https://docs.example.com/guide", "")).toBe(3);
    expect(urlTier("exa", "https://site.org/example-page", "")).toBe(2);
    expect(urlTier("exa", "https://site.org/ab", "My Example")).toBe(2);
    expect(urlTier("exa", "https://site.org/ab", "My sexample")).toBe(1);
    expect(urlTier("exa", "https://site.org/ab", "")).toBe(0);
  });

  test("a name: prefix > word start > anywhere", () => {
    expect(nameTier("re", "Report")).toBe(4);
    expect(nameTier("re", "my report")).toBe(3);
    expect(nameTier("re", "pure")).toBe(1);
    expect(nameTier("re", "abc")).toBe(0);
  });

  test("rows order by tier, whatever their visits", () => {
    const B = visit("https://example.com/");
    const A = visit("https://docs.example.com/guide", { count: 9 });
    const C = visit("https://site.org/example-page", { count: 9 });
    const D = visit("https://site.org/ab", { title: "My sexample", count: 9 });
    const r = rankLocal("exa", src({ visits: [D, C, A, B] }), NOW, { inline: false });
    expect(r.rows[0].kind).toBe("search");
    expect(r.rows.slice(1).map((x) => x.href)).toEqual([B.url, A.url, C.url, D.url]);
  });

  test("every word must match somewhere", () => {
    const other = visit("https://github.com/x", { title: "X" });
    const r = rankLocal("git bar", src({ visits: [GITHUB_DEEP, other] }), NOW, { inline: true });
    expect(r.rows.map((x) => x.href)).toEqual([searchRow("git bar").href, GITHUB_DEEP.url]);
  });
});

describe("inline fill", () => {
  test("a visit fills to its HOST, the reader's own letters kept", () => {
    const f = inlineFill("gi", src({ visits: [GITHUB_DEEP] }), NOW);
    expect(f?.text).toBe("github.com");
    expect(f?.row.href).toBe("https://github.com/");
    expect(inlineFill("GI", src({ visits: [GITHUB_DEEP] }), NOW)?.text).toBe("GIthub.com");
  });

  test("a typed path is completed to the stored url", () => {
    const f = inlineFill("github.com/f", src({ visits: [GITHUB_DEEP] }), NOW);
    expect(f?.text).toBe("github.com/foo/bar");
    expect(f?.row.href).toBe(GITHUB_DEEP.url);
  });

  test("typed `www.` matches a www site", () => {
    expect(inlineFill("www.ex", src({ visits: [visit("https://www.example.com/")] }), NOW)?.text).toBe("www.example.com");
  });

  test("nothing after whitespace, for no text, or for a text no visit starts with", () => {
    expect(inlineFill("gi x", src({ visits: [GITHUB_DEEP] }), NOW)).toBeNull();
    expect(inlineFill("", src({ visits: [GITHUB_DEEP] }), NOW)).toBeNull();
    expect(inlineFill("hub", src({ visits: [GITHUB_DEEP] }), NOW)).toBeNull();
  });

  test("visits are summed per host", () => {
    const visits = [visit("https://gitlab.com/a"), visit("https://github.com/a"), visit("https://github.com/b")];
    expect(inlineFill("gi", src({ visits }), NOW)?.text).toBe("github.com");
  });

  test("an app whose name starts with the text fills its name", () => {
    const f = inlineFill("gi", src({ places: [place("Gizmo", NOW)] }), NOW);
    expect(f?.text).toBe("gizmo");
    expect(f?.row.kind).toBe("app");
  });

  test("a shortcut picked twice beats plain frecency; picked once it does not fill", () => {
    const sc: OmniShortcut = { text: "gi", kind: "url", href: "https://gist.github.com/me", name: "Gists", n: 2, last: NOW };
    const visits = [visit("https://github.com/", { count: 50 })];
    const f = inlineFill("gi", src({ visits, shortcuts: [sc] }), NOW);
    expect(f?.text).toBe("gist.github.com/me");
    expect(f?.row.href).toBe(sc.href);
    expect(inlineFill("gi", src({ visits, shortcuts: [{ ...sc, n: 1 }] }), NOW)?.text).toBe("github.com");
  });

  test("an app fills its display name; its folder's name finds it but does not fill", () => {
    const app: OmniPlace = { ...place("standup-recap", NOW), name: "Standup Recap", alt: "standup-recap" };
    expect(inlineFill("stand", src({ places: [app] }), NOW)?.text).toBe("standup Recap");
    expect(inlineFill("standup-r", src({ places: [app] }), NOW)).toBeNull();
    const byFolder = rankLocal("standup-r", src({ places: [app] }), NOW, { inline: true });
    expect(byFolder.rows.map((x) => [x.kind, x.name])).toEqual([
      ["search", "standup-r"],
      ["app", "Standup Recap"],
    ]);
  });

  test("a fill the reader took (Tab, →) keeps its row as row 1, space and all", () => {
    const app: OmniPlace = { ...place("standup-recap", NOW), name: "Standup Recap", alt: "standup-recap" };
    const longer: OmniPlace = { ...place("standup-recap-2", NOW), name: "Standup Recap 2" };
    const r = rankLocal("standup Recap", src({ places: [longer, app] }), NOW, { inline: false, accepted: true });
    expect(r.rows[0]).toMatchObject({ kind: "app", name: "Standup Recap" });
    expect(r.fill).toBe("standup Recap");
  });
});

describe("row 1 is what Enter does", () => {
  test("(a) the inline fill, when there is one", () => {
    const r = rankLocal("gi", src({ visits: [GITHUB_DEEP] }), NOW, { inline: true });
    expect(r.fill).toBe("github.com");
    expect(r.rows[0].href).toBe("https://github.com/");
    expect(r.rows.map((x) => x.kind)).toEqual(["url", "url", "search"]);
  });

  test("(a) the fill onto a page that is a history row keeps its title and forget", () => {
    const r = rankLocal("gi", src({ visits: [visit("https://github.com/", { title: "GitHub", count: 5 })] }), NOW, { inline: true });
    expect(r.rows[0].name).toBe("GitHub");
    expect(r.rows[0].canForget).toBe(true);
    expect(r.rows).toHaveLength(2);
  });

  test("no fill (after a deletion): plain letters search", () => {
    const r = rankLocal("gi", src({ visits: [GITHUB_DEEP] }), NOW, { inline: false });
    expect(r.fill).toBeNull();
    expect(r.rows.map((x) => x.kind)).toEqual(["search", "url"]);
  });

  test("(c) a real address goes there", () => {
    const r = rankLocal("example.org", src(), NOW, { inline: true });
    expect(r.rows[0]).toMatchObject({ kind: "go", href: "https://example.org/" });
    expect(r.rows[1].kind).toBe("search");
    expect(rankLocal("localhost:3000", src(), NOW, { inline: true }).rows[0]).toMatchObject({ kind: "go", href: "http://localhost:3000/" });
  });

  test("(c') the text spells a visited page: that history row, on its stored scheme", () => {
    const dev = visit("http://devbox.internal/", { title: "Devbox", count: 2 });
    // After Tab / → accepted the fill (no fill any more), or typed whole.
    for (const typed of ["devbox.internal", "DevBox.Internal/", "www.devbox.internal"]) {
      const r = rankLocal(typed, src({ visits: [dev] }), NOW, { inline: false });
      expect(r.rows[0]).toMatchObject({ kind: "url", href: "http://devbox.internal/", name: "Devbox", canForget: true });
      expect(r.rows.some((x) => x.kind === "go")).toBe(false);
      expect(r.rows.map((x) => x.kind)).toEqual(["url", "search"]);
    }
    // With the fill on, the fill row is the same page, same scheme.
    const filled = rankLocal("devbox.internal", src({ visits: [dev] }), NOW, { inline: true });
    expect(filled.rows[0].href).toBe("http://devbox.internal/");
  });

  test("(c') the text is a visited HOST with no bare-host page: the address on the best visit's scheme", () => {
    const visits = [visit("http://devbox.internal/a", { count: 5 }), visit("https://devbox.internal/b")];
    const r = rankLocal("devbox.internal", src({ visits }), NOW, { inline: false });
    expect(r.rows[0]).toMatchObject({ kind: "go", href: "http://devbox.internal/" });
    // A bare-host page among them wins.
    const withRoot = rankLocal("devbox.internal", src({ visits: [...visits, visit("http://devbox.internal/", { title: "Root" })] }), NOW, { inline: false });
    expect(withRoot.rows[0]).toMatchObject({ kind: "url", href: "http://devbox.internal/", name: "Root" });
  });

  test("(c') a path's trailing slash is the reader's; a bare host's is not (D1740)", () => {
    const report = visit("https://site.test/report", { title: "Report" });
    expect(rankLocal("site.test/report/", src({ visits: [report] }), NOW, { inline: false }).rows[0]).toMatchObject({ kind: "go", href: "https://site.test/report/" });
    const slashed = visit("https://site.test/report/", { title: "Report" });
    expect(rankLocal("site.test/report/", src({ visits: [slashed] }), NOW, { inline: false }).rows[0]).toMatchObject({ kind: "url", href: slashed.url });
    const root = visit("https://site.test/", { title: "Root" });
    expect(rankLocal("site.test/", src({ visits: [root] }), NOW, { inline: false }).rows[0]).toMatchObject({ kind: "url", href: root.url });
  });

  test("visit fills differing in path case stay apart: the more used one fills (D1740)", () => {
    const visits = [visit("https://site.test/docs", { count: 1 }), visit("https://site.test/Docs", { count: 50 })];
    const r = rankLocal("site.test/", src({ visits }), NOW, { inline: true });
    expect(r.fill).toBe("site.test/Docs");
    expect(r.rows[0].href).toBe("https://site.test/Docs");
  });

  test("(c') the host in any case, the path only as typed (D1740)", () => {
    const report = visit("https://site.test/report", { title: "Report" });
    expect(rankLocal("Site.Test/report", src({ visits: [report] }), NOW, { inline: false }).rows[0]).toMatchObject({ kind: "url", href: report.url });
    expect(rankLocal("site.test/Report", src({ visits: [report] }), NOW, { inline: false }).rows[0]).toMatchObject({ kind: "go", href: "https://site.test/Report" });
    // The fill too: a path typed in another case fills nothing.
    const other = rankLocal("site.test/Re", src({ visits: [report] }), NOW, { inline: true });
    expect(other.fill).toBeNull();
    expect(other.rows[0]).toMatchObject({ kind: "go", href: "https://site.test/Re" });
    expect(rankLocal("Site.Test/re", src({ visits: [report] }), NOW, { inline: true }).fill).toBe("Site.Test/report");
    // And a learned pick's fill.
    const sc: OmniShortcut = { text: "site.test/re", kind: "url", href: report.url, name: "Report", n: 2, last: NOW };
    const learned = rankLocal("site.test/Re", src({ visits: [report], shortcuts: [sc] }), NOW, { inline: true });
    expect(learned.fill).toBeNull();
    expect(learned.rows[0]).toMatchObject({ kind: "go", href: "https://site.test/Re" });
    expect(rankLocal("site.test/re", src({ visits: [report], shortcuts: [sc] }), NOW, { inline: true }).fill).toBe("site.test/report");
  });

  test("(c') never over a scheme the reader typed, nor for plain words", () => {
    const dev = visit("http://devbox.internal/");
    expect(rankLocal("https://devbox.internal", src({ visits: [dev] }), NOW, { inline: false }).rows[0]).toMatchObject({ kind: "go", href: "https://devbox.internal/" });
    expect(rankLocal("devbox internal", src({ visits: [dev] }), NOW, { inline: false }).rows[0].kind).toBe("search");
  });

  test("(d) a shortcut learned for EXACTLY this text; a prefix of it does not lead", () => {
    const sc: OmniShortcut = { text: "notes", kind: "file", href: "/explorer/view/Users/me/notes.md", name: "notes.md", sub: "~", path: "/Users/me/notes.md", n: 2, last: NOW };
    const exact = rankLocal("notes", src({ shortcuts: [sc] }), NOW, { inline: true });
    expect(exact.rows.map((x) => [x.kind, x.href])).toEqual([
      ["file", sc.href],
      ["search", searchRow("notes").href],
    ]);
    const prefix = rankLocal("note", src({ shortcuts: [sc] }), NOW, { inline: true });
    expect(prefix.rows.map((x) => x.kind)).toEqual(["search", "file"]);
  });

  test("a shortcut picked ONCE is never row 1: above history, below row 1", () => {
    const sc: OmniShortcut = { text: "gi", kind: "url", href: "https://gist.github.com/me", name: "My gists", n: 1, last: NOW };
    const visits = [visit("https://github.com/", { title: "GitHub", count: 50 })];
    // The fill is history's; the gist row ranks right under it.
    const filled = rankLocal("gi", src({ visits, shortcuts: [sc] }), NOW, { inline: true });
    expect(filled.fill).toBe("github.com");
    expect(filled.rows.map((x) => x.href)).toEqual(["https://github.com/", sc.href, searchRow("gi").href]);
    // After a Backspace (no fill): the search leads, the gist row second.
    const plain = rankLocal("gi", src({ visits, shortcuts: [sc] }), NOW, { inline: false });
    expect(plain.rows.map((x) => x.href)).toEqual([searchRow("gi").href, sc.href, "https://github.com/"]);
  });

  test("(e) plain words never open a file: the search leads, files come below it", () => {
    const shown = rankLocal("quarterly report", src(), NOW, { inline: true }).rows;
    expect(shown.map((x) => x.kind)).toEqual(["search"]);
    const file = row("file", "/explorer/view/Users/me/quarterly report.pdf", "quarterly report.pdf");
    const merged = mergeAsync(shown, [file], { inlined: false });
    expect(merged.map((x) => x.kind)).toEqual(["search", "file"]);
    // One word that no page or app starts with: the same.
    expect(rankLocal("report", src(), NOW, { inline: true }).rows[0].kind).toBe("search");
  });

  test("(b) a confirmed path making room never drops the row the arrows are on (D1740)", () => {
    const others = [1, 2, 3, 4, 5, 6, 7].map((i) => row("url", `https://r${i}.test/`));
    const shown = [searchRow("~/a"), ...others];
    const pasted: OmniRow = { ...row("file", "/explorer/view/Users/me/a", "a"), pasted: true };
    const out = mergeAsync(shown, [pasted], { inlined: false, keepKey: others[6].key });
    expect(out).toHaveLength(8);
    expect(out.map((x) => x.key)).toEqual([pasted.key, ...others.slice(0, 5).map((x) => x.key), others[6].key, "search"]);
    expect(mergeAsync(shown, [pasted], { inlined: false }).map((x) => x.key)).toContain(others[5].key);
  });

  test("(b) a typed path the server confirmed leads, the search goes last", () => {
    const shown = rankLocal("~/notes.md", src(), NOW, { inline: true }).rows;
    expect(shown[0].kind).toBe("search");
    const pasted: OmniRow = { ...row("file", "/explorer/view/Users/me/notes.md", "notes.md"), pasted: true };
    expect(mergeAsync(shown, [pasted], { inlined: false }).map((x) => x.kind)).toEqual(["file", "search"]);
    // Never over an inline fill.
    const filled = [row("url", "https://x.com/"), searchRow("x")];
    expect(mergeAsync(filled, [pasted], { inlined: true }).map((x) => x.kind)).toEqual(["url", "file", "search"]);
  });
});

describe("open tabs", () => {
  const tab: OmniTab = {
    id: "t1",
    label: "Bar · GitHub",
    url: "/browser?url=" + encodeURIComponent(GITHUB_DEEP.url),
    kind: "web",
    icon: null,
    home: false,
  };

  test("a tab on a page beats the history row to it", () => {
    const r = rankLocal("github", src({ visits: [GITHUB_DEEP], tabs: [tab] }), NOW, { inline: false });
    const toPage = r.rows.filter((x) => x.dest === destOf("url", GITHUB_DEEP.url));
    expect(toPage).toHaveLength(1);
    expect(toPage[0]).toMatchObject({ kind: "tab", tabId: "t1", learn: "url" });
  });

  test("another tab by its label", () => {
    const apps: OmniTab = { id: "t2", label: "Gizmo", url: "/apps/gizmo", kind: "app", icon: null, home: false };
    const r = rankLocal("giz", src({ tabs: [apps] }), NOW, { inline: false });
    expect(r.rows.map((x) => x.kind)).toEqual(["search", "tab"]);
  });
});

describe("one row per place: the open tab wins", () => {
  const webTab = (id: string, url: string, label: string): OmniTab => ({ id, label, url: "/browser?url=" + encodeURIComponent(url), kind: "web", icon: null, home: false });

  test("a shortcut learned for the text, its page open in a tab: the tab is row 1", () => {
    const sc: OmniShortcut = { text: "pu", kind: "url", href: "https://github.com/pulls", name: "Pull requests", n: 2, last: NOW };
    const r = rankLocal("pu", src({ shortcuts: [sc], tabs: [webTab("t9", sc.href, "Pull requests")] }), NOW, { inline: true });
    expect(r.rows.map((x) => x.kind)).toEqual(["tab", "search"]);
    expect(r.rows[0].tabId).toBe("t9");
  });

  test("an inline fill onto a page open in a tab: the tab, keeping the fill", () => {
    const sc: OmniShortcut = { text: "gi", kind: "url", href: "https://github.com/", name: "GitHub", n: 2, last: NOW };
    const r = rankLocal("gi", src({ shortcuts: [sc], tabs: [webTab("t1", "https://github.com/", "GitHub")] }), NOW, { inline: true });
    expect(r.fill).toBe("github.com");
    expect(r.rows[0]).toMatchObject({ kind: "tab", tabId: "t1", fill: "github.com" });
    expect(r.rows).toHaveLength(2);
  });

  test("an app open in a tab (its entry page or its app page): one row, the tab", () => {
    const app: OmniPlace = { ...place("Standup", NOW), alias: destOf("app", "/apps/Users/me/Fused/local/Standup") };
    const onPage: OmniTab = { id: "t3", label: "Standup Recap", url: "/apps/Users/me/Fused/local/Standup?_tab=overview", kind: "app", icon: null, home: false };
    const typed = rankLocal("stand", src({ places: [app], tabs: [onPage] }), NOW, { inline: false });
    expect(typed.rows.map((x) => x.kind)).toEqual(["search", "tab"]);
    const filled = rankLocal("stand", src({ places: [app], tabs: [onPage] }), NOW, { inline: true });
    expect(filled.fill).toBe("standup");
    expect(filled.rows.map((x) => x.kind)).toEqual(["tab", "search"]);
    const onEntry: OmniTab = { ...onPage, id: "t4", url: app.href + "?v=1" };
    expect(rankLocal("stand", src({ places: [app], tabs: [onEntry] }), NOW, { inline: false }).rows.map((x) => x.kind)).toEqual(["search", "tab"]);
  });

  test("an app found by its folder name, its tab labelled otherwise: still the tab (D1740)", () => {
    const app: OmniPlace = { ...place("standup-recap", NOW), name: "Standup Recap", alt: "standup-recap" };
    const onApp: OmniTab = { id: "t5", label: "Standup Recap", url: app.href, kind: "app", icon: null, home: false };
    const r = rankLocal("standup-r", src({ places: [app], tabs: [onApp] }), NOW, { inline: false });
    expect(r.rows.map((x) => [x.kind, x.tabId ?? null])).toEqual([
      ["search", null],
      ["tab", "t5"],
    ]);
    // A tab the text names nothing of, and no row to its place: not listed.
    const other: OmniTab = { id: "t6", label: "Gizmo", url: "/apps/gizmo", kind: "app", icon: null, home: false };
    expect(rankLocal("standup-r", src({ places: [app], tabs: [onApp, other] }), NOW, { inline: false }).rows.some((x) => x.tabId === "t6")).toBe(false);
  });

  test("a tab the text does not name, taking a visit's place, still matches when the answer lands (D1740)", () => {
    const doc = visit("https://site.test/doc", { title: "Quarterly" });
    const r = rankLocal("quarterly", src({ visits: [doc], tabs: [webTab("t8", doc.url, "Dashboard")] }), NOW, { inline: false });
    expect(r.rows.map((x) => [x.kind, x.tabId ?? null])).toEqual([
      ["search", null],
      ["tab", "t8"],
    ]);
    expect(dropStale(r.rows, "quarterly", null).map((x) => x.kind)).toEqual(["search", "tab"]);
    // Matched as fresh ranking matches: the tab, or the visit it took, each alone.
    const tab = r.rows[1];
    expect(rankLocal("quarterly dashboard", src({ visits: [doc], tabs: [webTab("t8", doc.url, "Dashboard")] }), NOW, { inline: false }).rows.map((x) => x.kind)).toEqual(["search"]);
    expect(rowMatches(tab, "quarterly dashboard")).toBe(false);
    expect(rowMatches(tab, "dashboard site.test")).toBe(true);
    expect(rowMatches(tab, "quarterly site.test")).toBe(true);
  });

  test("a tab taking a learned row keeps its learned rank above history (D1740)", () => {
    const sc: OmniShortcut = { text: "down", kind: "url", href: "https://dl.example.com/", name: "Downloads", n: 1, last: NOW };
    const visits = [visit(sc.href, { title: "Downloads" }), visit("https://other.example.com/down", { title: "down", count: 40 })];
    const r = rankLocal("down", src({ visits, shortcuts: [sc], tabs: [webTab("t7", sc.href, "Downloads")] }), NOW, { inline: false });
    expect(r.rows.map((x) => x.kind)).toEqual(["search", "tab", "url"]);
    expect(r.rows[1]).toMatchObject({ tabId: "t7", learned: true });
  });

  test("a shell page's destination: decoded, its params and a trailing slash aside", () => {
    expect(destOf("app", "/explorer/view/Users/me/Standup%20Recap/index.html?x=1")).toBe(destOf("tab", "/explorer/view/Users/me/Standup Recap/index.html"));
    expect(destOf("folder", "/explorer/view/Users/me/a/")).toBe(destOf("folder", "/explorer/view/Users/me/a"));
  });

  test("an async app row to a place shown under another address (its alias) is not added", () => {
    const tab: OmniRow = { ...row("tab", "/apps/Users/me/x"), tabId: "t" };
    const app: OmniRow = { ...row("app", "/explorer/view/Users/me/x/index.html"), alias: destOf("app", "/apps/Users/me/x") };
    expect(mergeAsync([searchRow("x"), tab], [app], { inlined: false }).map((x) => x.kind)).toEqual(["search", "tab"]);
  });
});

describe("a learned shortcut is a rank, not a row", () => {
  const app: OmniPlace = { ...place("standup-recap", NOW), name: "Standup Recap", alt: "standup-recap" };
  // Learned once from a "Switch to tab" row: kind file, no folder, no path.
  const stale: OmniShortcut = { text: "standup", kind: "file", href: app.href, name: "Standup Recap", sub: "", path: "", n: 4, last: NOW };

  test("a stale snapshot to a live app: the app's row, with the shortcut's rank", () => {
    const r = rankLocal("stand", src({ places: [app], shortcuts: [stale] }), NOW, { inline: false });
    const toApp = r.rows.filter((x) => x.dest === destOf("app", app.href));
    expect(toApp).toHaveLength(1);
    expect(toApp[0]).toMatchObject({ kind: "app", name: "Standup Recap", sub: app.sub, path: app.path, icon: app.icon });
    // Picked 4 times for these letters: row 1 for the exact text, and the fill.
    const exact = rankLocal("standup", src({ places: [app], shortcuts: [stale] }), NOW, { inline: false });
    expect(exact.rows[0]).toMatchObject({ kind: "app", sub: app.sub });
    const filled = rankLocal("stand", src({ places: [app], shortcuts: [stale] }), NOW, { inline: true });
    expect(filled.fill).toBe("standup Recap");
    expect(filled.rows[0].kind).toBe("app");
  });

  test("nothing live to it: the stored row", () => {
    const gone: OmniShortcut = { text: "notes", kind: "file", href: "/explorer/view/Users/me/old/notes.md", name: "notes.md", sub: "~/old", path: "/Users/me/old/notes.md", n: 2, last: NOW };
    const r = rankLocal("note", src({ places: [app], shortcuts: [gone] }), NOW, { inline: false });
    expect(r.rows[1]).toMatchObject({ kind: "file", name: "notes.md", sub: "~/old", href: gone.href });
  });

  test("a shortcut to a visited page: the history row (it can be forgotten)", () => {
    const sc: OmniShortcut = { text: "pr", kind: "url", href: "https://github.com/pulls", name: "old name", n: 1, last: NOW };
    const r = rankLocal("pr", src({ visits: [visit(sc.href, { title: "Pull requests" })], shortcuts: [sc] }), NOW, { inline: false });
    expect(r.rows[1]).toMatchObject({ kind: "url", name: "Pull requests", canForget: true });
    expect(r.rows).toHaveLength(2);
  });

  test("picking a tab teaches what it shows; a tab on nothing known teaches nothing", () => {
    const appTab: OmniRow = { ...row("tab", app.href, "Standup Recap"), tabId: "t", learn: null };
    expect(learnTarget(appTab, src({ places: [app] }))).toEqual({ kind: "app", href: app.href, name: "Standup Recap", sub: app.sub, path: app.path });
    const webTab: OmniRow = { ...row("tab", "https://github.com/pulls", "PRs"), tabId: "w", learn: "url" };
    expect(learnTarget(webTab, src())).toMatchObject({ kind: "url", href: "https://github.com/pulls", path: "" });
    const other: OmniRow = { ...row("tab", "/tasks", "Tasks"), tabId: "x", learn: null };
    expect(learnTarget(other, src({ places: [app] }))).toBeNull();
  });
});

describe("rows landing re-rank by relevance below row 1", () => {
  const midTitle: OmniPlace = { ...place("photo-diet", NOW), name: "One photo, 316 MB, zero downloads", alt: "photo-diet" };
  const downloads: OmniRow = { ...row("folder", "/explorer/view/Users/me/Downloads", "Downloads"), path: "/Users/me/Downloads", sub: "~" };

  test("quality: whole name > start > word start > anywhere, across kinds", () => {
    expect(quality(downloads, "downloads")).toBe(4);
    expect(quality(downloads, "down")).toBe(3);
    expect(quality(placeLike(midTitle), "downloads")).toBe(2);
    expect(quality({ kind: "url", name: "GitHub", href: "https://github.com/" }, "github.com")).toBe(4);
    expect(quality({ kind: "app", name: "Xyz", href: "/a" }, "q")).toBe(0);
  });

  test("an exact-name folder lands above a mid-title app; the search stays row 1", () => {
    const shown = rankLocal("downloads", src({ places: [midTitle] }), NOW, { inline: true }).rows;
    expect(shown.map((x) => x.kind)).toEqual(["search", "app"]);
    const landed = mergeLanded(shown, [downloads], "downloads", { inlined: false, inList: false });
    expect(landed.map((x) => x.name)).toEqual(["downloads", "Downloads", "One photo, 316 MB, zero downloads"]);
  });

  test("row 1 and the trailing search row never move; at most 8", () => {
    const go = goRow("dl.com", "https://dl.com/");
    const weak = Array.from({ length: 6 }, (_, i) => ({ ...row("url", `https://x${i}.com/`, `has dl ${i}`), score: 10 }));
    const shown = [go, ...weak, searchRow("dl.com")];
    const exactFile: OmniRow = { ...row("file", "/explorer/view/dl.com", "dl.com"), path: "/x/dl.com", sub: "~/x" };
    const out = mergeLanded(shown, [exactFile], "dl.com", { inlined: false, inList: false });
    expect(out).toHaveLength(8);
    expect(out[0].key).toBe(go.key);
    expect(out[1].key).toBe(exactFile.key);
    expect(out[7].kind).toBe("search");
  });

  test("with the reader in the list (arrowed, or the pointer over it): append-only", () => {
    const shown = rankLocal("downloads", src({ places: [midTitle] }), NOW, { inline: true }).rows;
    const landed = mergeLanded(shown, [downloads], "downloads", { inlined: false, inList: true });
    expect(landed.map((x) => x.name)).toEqual(["downloads", "One photo, 316 MB, zero downloads", "Downloads"]);
  });

  test("a held row that the answer names takes the answer's place, not its old one", () => {
    const dl = (sub: string, path: string): OmniRow => ({ ...row("folder", `/explorer/view${path}`, "Downloads"), path, sub });
    const movies = dl("~/Movies/CacheClip/audio/Users/me", "/Users/me/Movies/CacheClip/audio/Users/me/Downloads");
    const home = dl("~", "/Users/me/Downloads");
    const cloud = dl("~/Library/Mobile Documents/com~apple~CloudDocs", "/Users/me/Library/Mobile Documents/com~apple~CloudDocs/Downloads");
    const out = mergeLanded([searchRow("downloads"), movies], [home, cloud, { ...movies }], "downloads", { inlined: false, inList: false });
    expect(out.map((x) => x.sub)).toEqual(["", home.sub, cloud.sub, movies.sub]);
    // In the list: append-only, the held row stays where it was.
    const held = mergeLanded([searchRow("downloads"), movies], [home, cloud, { ...movies }], "downloads", { inlined: false, inList: true });
    expect(held.map((x) => x.sub)).toEqual(["", movies.sub, home.sub, cloud.sub]);
  });

  test("the server's own order holds among its rows on a tie", () => {
    const a = row("file", "/explorer/view/a/report-b.md", "report-b.md");
    const b = row("file", "/explorer/view/a/report-a.md", "report-a.md");
    const out = mergeLanded([searchRow("report")], [a, b], "report", { inlined: false, inList: false });
    expect(out.map((x) => x.name)).toEqual(["report", "report-b.md", "report-a.md"]);
  });
});

/** A place as the row it becomes (for `quality`). */
function placeLike(p: OmniPlace): Pick<OmniRow, "kind" | "name" | "href" | "alt"> {
  return { kind: p.kind, name: p.name, href: p.href, ...(p.alt ? { alt: p.alt } : {}) };
}

describe("the next key, while its answer is pending", () => {
  const notesMd: OmniRow = { ...row("file", "/explorer/view/Users/me/notes.md", "notes.md"), path: "/Users/me/notes.md", sub: "~" };
  const noteApp: OmniRow = { ...row("app", "/explorer/view/Users/me/Fused/local/notebook/index.html", "Notebook"), path: "/Users/me/Fused/local/notebook" };
  const site = row("url", "https://nodejs.org/", "nodejs.org");
  const file = (n: string): OmniRow => ({ ...row("file", `/explorer/view/x/${n}`, n), path: `/x/${n}`, sub: "~/x" });

  test("a tab both fresh and held is listed once (D1740)", () => {
    const dl: OmniTab = { id: "dl", label: "Downloads", url: "/explorer/view/Users/me/Downloads", kind: "folder", icon: null, home: false };
    const shown = rankLocal("d", src({ tabs: [dl] }), NOW, { inline: false }).rows;
    const next = carryOver(shown, rankLocal("do", src({ tabs: [dl] }), NOW, { inline: false }).rows, "do");
    const keys = next.map((x) => x.key);
    expect(keys.filter((k) => k === "tab:dl")).toHaveLength(1);
    expect(new Set(keys).size).toBe(keys.length);
  });

  test("every row on screen is held: matching first, then the rest; row 1 follows the text", () => {
    const out = carryOver([searchRow("no"), site, notesMd, noteApp], rankLocal("not", src(), NOW, { inline: true }).rows, "not");
    expect(out.map((x) => x.key)).toEqual(["search", notesMd.key, noteApp.key, site.key]);
    expect(out[0].name).toBe("not");
  });

  test("n → no → not → note → notes with disjoint answers: the count never drops", () => {
    let shown = [searchRow("n"), ...["n1.txt", "n2.txt", "n3.txt", "n4.txt", "n5.txt", "n6.txt", "n7.txt"].map(file)];
    for (const typed of ["no", "not", "note", "notes"]) {
      const next = carryOver(shown, rankLocal(typed, src(), NOW, { inline: true }).rows, typed);
      expect(next).toHaveLength(shown.length);
      expect(next[0]).toMatchObject({ kind: "search", name: typed });
      // The answer for `typed` lands: the stale rows go, its own rows come.
      shown = mergeLanded(dropStale(next, typed, null), [1, 2, 3, 4, 5, 6, 7].map((i) => file(`${typed}_${i}`)), typed, { inlined: false, inList: false });
      expect(shown).toHaveLength(8);
    }
  });

  test("the held rows that do not match leave when the answer lands, fails or is late; the arrowed one stays", () => {
    const held = [searchRow("notes"), file("note_1"), notesMd, file("note_2")];
    expect(dropStale(held, "notes", null).map((x) => x.key)).toEqual(["search", notesMd.key]);
    expect(dropStale(held, "notes", file("note_2").key).map((x) => x.key)).toEqual(["search", notesMd.key, file("note_2").key]);
  });

  test("a row picked once for this text stays when the answer lands, though its name lacks the text (D1740)", () => {
    const app: OmniPlace = { ...place("standup-recap", NOW), name: "Standup Recap" };
    const sc: OmniShortcut = { text: "zq", kind: "app", href: app.href, name: "Standup Recap", sub: "", path: app.path, n: 1, last: NOW };
    const sources = src({ places: [app], shortcuts: [sc] });
    const shown = rankLocal("zq", sources, NOW, { inline: true }).rows;
    expect(shown.map((x) => x.kind)).toEqual(["search", "app"]);
    expect(dropStale(shown, "zq", null).map((x) => x.kind)).toEqual(["search", "app"]);
    // One more key the shortcut was not learned for: held, then it leaves.
    const next = carryOver(shown, rankLocal("zqy", sources, NOW, { inline: true }).rows, "zqy");
    expect(next.map((x) => x.kind)).toEqual(["search", "app"]);
    expect(dropStale(next, "zqy", null).map((x) => x.kind)).toEqual(["search"]);
  });

  test("a held row learned for an earlier text loses that rank though it still matches (D1740)", () => {
    const sc: OmniShortcut = { text: "n", kind: "file", href: notesMd.href, name: "notes.md", sub: "~", path: notesMd.path, n: 1, last: NOW };
    const shown = rankLocal("n", src({ shortcuts: [sc] }), NOW, { inline: false }).rows;
    expect(shown.find((x) => x.href === notesMd.href)?.learned).toBe(true);
    const next = carryOver(shown, rankLocal("no", src({ shortcuts: [sc] }), NOW, { inline: false }).rows, "no");
    expect(next.find((x) => x.href === notesMd.href)?.learned).toBe(false);
    // So an exact name that lands outranks it, as when "no" is typed at once.
    const exactNo = file("no");
    expect(mergeLanded(dropStale(next, "no", null), [exactNo], "no", { inlined: false, inList: false }).map((x) => x.name)).toEqual(["no", "no", "notes.md"]);
  });

  test("row 1 switches at once (here to the typed address); the search row stays last", () => {
    const out = carryOver([searchRow("notes"), notesMd], rankLocal("notes.md", src(), NOW, { inline: true }).rows, "notes.md");
    expect(out.map((x) => x.kind)).toEqual(["go", "file", "search"]);
  });

  test("fresh local rows come right under row 1; never more rows than shown unless they add some; at most 8", () => {
    const app: OmniPlace = { ...place("notary", NOW), name: "Notary" };
    const shown = [searchRow("no"), notesMd, ...[0, 1, 2, 3, 4, 5].map((i) => file(`no${i}.txt`))];
    const out = carryOver(shown, rankLocal("no", src({ places: [app] }), NOW, { inline: false }).rows, "no");
    expect(out).toHaveLength(8);
    expect(out[1].name).toBe("Notary");
    expect(out[2].key).toBe(notesMd.key);
    const few = carryOver([searchRow("x"), site], rankLocal("xy", src(), NOW, { inline: true }).rows, "xy");
    expect(few.map((x) => x.key)).toEqual(["search", site.key]);
  });
});

describe("an open tab's dim part", () => {
  test("the item it shows (an app's folder), else its page's path with ~", () => {
    const app: OmniPlace = { ...place("standup-recap", NOW), name: "Standup Recap" };
    const onApp: OmniTab = { id: "a", label: "Standup Recap", url: app.href, kind: "app", icon: null, home: false };
    const dl1: OmniTab = { id: "d1", label: "Downloads", url: "/explorer/view/Users/me/Downloads", kind: "folder", icon: null, home: false };
    const dl2: OmniTab = { id: "d2", label: "Downloads", url: "/explorer/view/Users/me/old/Downloads?x=1", kind: "folder", icon: null, home: false };
    const r = rankLocal("downloads", src({ tabs: [dl1, dl2], home: "/Users/me" }), NOW, { inline: false });
    expect(r.rows.filter((x) => x.kind === "tab").map((x) => x.sub)).toEqual(["~/Downloads", "~/old/Downloads"]);
    const a = rankLocal("stand", src({ tabs: [onApp], places: [app] }), NOW, { inline: false });
    expect(a.rows.find((x) => x.kind === "tab")?.sub).toBe(app.sub);
  });
});

describe("mergeAsync: stable", () => {
  test("rows shown keep their places; new ones before the search row", () => {
    const go = goRow("a.com", "https://a.com/");
    const A = row("url", "https://a.com/x");
    const B = row("url", "https://b.com/");
    const shown = [go, A, B, searchRow("a.com")];
    const X = row("file", "/explorer/view/x");
    const Y = row("file", "/explorer/view/y");
    const out = mergeAsync(shown, [X, row("url", "https://a.com/x", "dup"), Y], { inlined: false });
    expect(out.map((x) => x.key)).toEqual([go.key, A.key, B.key, X.key, Y.key, "search"]);
  });

  test("one file under two addresses (two answers, one path): one row", () => {
    const a: OmniRow = { ...row("file", "/explorer/view/Users/me/Fused/NOTES.md", "NOTES.md"), path: "/Users/me/Fused/NOTES.md", sub: "~/Fused" };
    const b: OmniRow = { ...row("file", "/explorer/view/Users/me/Fused/NOTES.md?x", "NOTES.md"), key: "file:b", dest: "p:other", path: "/Users/me/Fused/NOTES.md", sub: "~/Fused" };
    expect(mergeAsync([searchRow("n"), a], [b], { inlined: false })).toHaveLength(2);
    const pasted: OmniRow = { ...b, pasted: true };
    expect(mergeAsync([searchRow("n"), a], [pasted], { inlined: false }).map((x) => x.key)).toEqual(["file:b", "search"]);
  });

  test("at most 8, the search row kept last", () => {
    const shown = [goRow("a.com", "https://a.com/"), ...Array.from({ length: 6 }, (_, i) => row("url", `https://s${i}.com/`)), searchRow("a.com")];
    const out = mergeAsync(shown, [row("file", "/explorer/view/x")], { inlined: false });
    expect(out).toHaveLength(8);
    expect(out[7].kind).toBe("search");
    expect(out.some((x) => x.kind === "file")).toBe(false);
  });
});

describe("the field's selection", () => {
  const rows = [
    { key: "r0", fill: "github.com" },
    { key: "r1", fill: "https://github.com/foo" },
    { key: "r2", fill: "gi" },
  ];
  const typed = omniReducer(OMNI_IDLE, { type: "type", text: "gi", fill: "github.com", open: true });

  test("typed: row 1 selected, the fill shown", () => {
    expect(typed).toMatchObject({ typed: "gi", fill: "github.com", sel: 0, selKey: null, temp: null, open: true });
    expect(shownText(typed)).toBe("github.com");
  });

  test("the arrows show a row's text, wrap, and back on row 1 show the fill", () => {
    const one = omniReducer(typed, { type: "arrow", dir: 1, rows });
    expect(one.sel).toBe(1);
    expect(shownText(one)).toBe("https://github.com/foo");
    const two = omniReducer(one, { type: "arrow", dir: 1, rows });
    const wrapped = omniReducer(two, { type: "arrow", dir: 1, rows });
    expect(wrapped.sel).toBe(0);
    expect(shownText(wrapped)).toBe("github.com");
    expect(omniReducer(typed, { type: "arrow", dir: -1, rows }).sel).toBe(2);
  });

  test("Esc on an arrowed row: back to what was typed (and its fill), the list stays up on row 1", () => {
    const arrowed = omniReducer(typed, { type: "arrow", dir: 1, rows });
    const back = omniReducer(arrowed, { type: "escape" });
    expect(back).toMatchObject({ open: true, temp: null, sel: 0, selKey: null, fill: "github.com" });
    expect(shownText(back)).toBe("github.com");
    // The empty field's list: back to nothing selected.
    const zero = omniReducer(OMNI_IDLE, { type: "type", text: "", fill: null, open: true, zero: true });
    const zeroBack = omniReducer(omniReducer(zero, { type: "arrow", dir: 1, rows }), { type: "escape" });
    expect(zeroBack).toMatchObject({ open: true, sel: -1, temp: null });
    expect(shownText(zeroBack)).toBe("");
  });

  test("Esc with the list up and no row's text: it closes, the field is what was typed; the next Esc is not the list's", () => {
    const arrowed = omniReducer(typed, { type: "arrow", dir: 1, rows });
    const esc = omniReducer(omniReducer(arrowed, { type: "escape" }), { type: "escape" });
    expect(esc.open).toBe(false);
    expect(shownText(esc)).toBe("gi");
    expect(omniReducer(esc, { type: "escape" })).toBe(esc);
    expect(omniReducer(esc, { type: "arrow", dir: 1, rows })).toBe(esc);
  });

  test("blur: the list goes, the field keeps what was typed (no fill, no row's text)", () => {
    const arrowed = omniReducer(typed, { type: "arrow", dir: 1, rows });
    const out = omniReducer(arrowed, { type: "blur" });
    expect(out).toMatchObject({ open: false, fill: null, temp: null, typed: "gi" });
    expect(shownText(out)).toBe("gi");
    expect(omniReducer(out, { type: "blur" })).toBe(out);
  });

  test("typing resets the selection to row 1", () => {
    const arrowed = omniReducer(typed, { type: "arrow", dir: 1, rows });
    const again = omniReducer(arrowed, { type: "type", text: "git", fill: "github.com", open: true });
    expect(again.sel).toBe(0);
    expect(again.temp).toBeNull();
  });

  test("the empty field's list: nothing selected until an arrow", () => {
    const zero = omniReducer(OMNI_IDLE, { type: "type", text: "", fill: null, open: true, zero: true });
    expect(zero.sel).toBe(-1);
    expect(omniReducer(zero, { type: "arrow", dir: 1, rows })).toMatchObject({ sel: 0, temp: "github.com" });
    expect(omniReducer(zero, { type: "arrow", dir: -1, rows })).toMatchObject({ sel: 2, temp: "gi" });
  });

  test("rows arriving under an arrowed selection: it stays on its row (by key), the text unchanged", () => {
    const onSearch = omniReducer(omniReducer(typed, { type: "arrow", dir: 1, rows }), { type: "arrow", dir: 1, rows });
    expect(onSearch).toMatchObject({ sel: 2, selKey: "r2", temp: "gi" });
    const grown = [rows[0], rows[1], { key: "file", fill: "a.csv" }, rows[2]];
    const after = omniReducer(onSearch, { type: "rows", rows: grown });
    expect(after.sel).toBe(3);
    expect(grown[after.sel].key).toBe("r2");
    expect(shownText(after)).toBe("gi");
    // A confirmed path inserted as row 1 moves it too.
    const pasted = [{ key: "pasted", fill: "~/a" }, ...grown];
    expect(omniReducer(after, { type: "rows", rows: pasted }).sel).toBe(4);
  });

  test("rows arriving with no arrow pressed: row 1 stays selected, whatever row 1 now is", () => {
    const after = omniReducer(typed, { type: "rows", rows: [{ key: "pasted", fill: "~/a" }, ...rows] });
    expect(after.sel).toBe(0);
    expect(after.selKey).toBeNull();
  });

  test("each edit is counted (the fill is selected again even onto the same text)", () => {
    const again = omniReducer(typed, { type: "type", text: "gi", fill: "github.com", open: true });
    expect(again.edits).toBe(typed.edits + 1);
  });

  test("a forgotten row: the selection stays on its index", () => {
    const onLast = omniReducer(omniReducer(typed, { type: "arrow", dir: 1, rows }), { type: "arrow", dir: 1, rows });
    const after = omniReducer(onLast, { type: "removed", rows: rows.slice(0, 2) });
    expect(after.sel).toBe(1);
    expect(shownText(after)).toBe("https://github.com/foo");
    expect(omniReducer(typed, { type: "removed", rows: [] }).open).toBe(false);
  });

  test("an edit fills in only when typed at the end", () => {
    expect(inlineAllowed({ inputType: "insertText" }, 2, 2)).toBe(true);
    expect(inlineAllowed({ inputType: "deleteContentBackward" }, 1, 1)).toBe(false);
    expect(inlineAllowed({ inputType: "deleteContentForward" }, 1, 1)).toBe(false);
    expect(inlineAllowed({ inputType: "insertFromPaste" }, 5, 5)).toBe(false);
    expect(inlineAllowed({ inputType: "insertCompositionText", isComposing: true }, 2, 2)).toBe(false);
    expect(inlineAllowed({ inputType: "insertText" }, 1, 2)).toBe(false);
  });
});

describe("the empty field of a blank tab", () => {
  test("the most used pages (five), then the desk, then the recents; no search row", () => {
    const visits = [1, 2, 3, 4, 5, 6, 7].map((c) => visit(`https://s${c}.com/`, { count: c }));
    const older = place("Older", NOW - 10 * DAY);
    const newer = place("Newer", NOW);
    const recent = row("file", "/explorer/view/Users/me/a.csv", "a.csv");
    const out = zeroRows(src({ visits, places: [older, newer] }), NOW, [recent]);
    expect(out.map((x) => x.name)).toEqual(["s7.com", "s6.com", "s5.com", "s4.com", "s3.com", "Newer", "Older", "a.csv"]);
    expect(out.some((x) => x.kind === "search")).toBe(false);
  });

  test("never more than 8, and one row per place", () => {
    const visits = [1, 2].map((c) => visit(`https://s${c}.com/`, { count: c }));
    const dup = row("url", "https://s2.com/");
    const out = zeroRows(src({ visits }), NOW, [dup, ...Array.from({ length: 10 }, (_, i) => row("file", `/explorer/view/f${i}`))]);
    expect(out).toHaveLength(8);
    expect(out.filter((x) => x.dest === dup.dest)).toHaveLength(1);
  });
});
