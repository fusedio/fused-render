import { describe, expect, test } from "bun:test";
import { installOwnStylesheets, ownSheet } from "./own-stylesheets";

// A stand-in for CSSStyleSheet that records what was written to it.
function fakeSheet(href: string | null, rules = 3, opts: { locked?: boolean } = {}) {
  const log: string[] = [];
  const sheet = {
    href,
    cssRules: { length: rules },
    insertRule(rule: string, index = 0) {
      if (opts.locked) throw new Error("SecurityError");
      log.push(`insert ${rule} @${index}`);
      sheet.cssRules.length += 1;
      return index;
    },
    deleteRule(index: number) {
      log.push(`delete @${index}`);
      sheet.cssRules.length -= 1;
    },
  };
  return { sheet, log };
}

describe("ownSheet", () => {
  test("writes one empty rule at the end and takes it out again", () => {
    const { sheet, log } = fakeSheet("/static/shell-dist/assets/main-abc.css", 7);
    expect(ownSheet(sheet)).toBe(true);
    expect(log).toEqual(["insert .fused-own-sheet{} @7", "delete @7"]);
    expect(sheet.cssRules.length).toBe(7);
  });

  test("a sheet is copied once, however often it is asked", () => {
    const { sheet, log } = fakeSheet("/a.css");
    ownSheet(sheet);
    expect(ownSheet(sheet)).toBe(true);
    expect(log.length).toBe(2);
  });

  test("an inline sheet is never shared, so it is left alone", () => {
    const { sheet, log } = fakeSheet(null);
    expect(ownSheet(sheet)).toBe(false);
    expect(log).toEqual([]);
  });

  test("a sheet that cannot be written is skipped, and tried again later", () => {
    const locked = fakeSheet("https://elsewhere.example/x.css", 1, { locked: true });
    expect(ownSheet(locked.sheet)).toBe(false);
    expect(ownSheet(null)).toBe(false);
    expect(ownSheet(undefined)).toBe(false);
  });
});

describe("installOwnStylesheets", () => {
  // The smallest document the installer reads: links, a head, no observer.
  function fakeDoc(links: unknown[]) {
    return { querySelectorAll: () => links, head: null } as unknown as Document;
  }
  function fakeLink(rel: string, sheet: unknown) {
    const listeners: (() => void)[] = [];
    const link = {
      tagName: "LINK",
      rel,
      sheet,
      addEventListener: (_: string, fn: () => void) => listeners.push(fn),
    };
    return { link, load: () => listeners.forEach((fn) => fn()) };
  }

  test("owns the stylesheets already linked, and only those", () => {
    const main = fakeSheet("/main.css");
    const icon = fakeSheet("/favicon.ico");
    installOwnStylesheets(
      fakeDoc([fakeLink("stylesheet", main.sheet).link, fakeLink("icon", icon.sheet).link, fakeLink("modulepreload", null).link]),
    );
    expect(main.log.length).toBe(2);
    expect(icon.log.length).toBe(0);
  });

  test("a link still loading is owned when it has loaded", () => {
    const late = fakeSheet("/chunk.css");
    const pending = fakeLink("stylesheet", null);
    installOwnStylesheets(fakeDoc([pending.link]));
    expect(late.log.length).toBe(0);
    pending.link.sheet = late.sheet;
    pending.load();
    expect(late.log.length).toBe(2);
  });
});
