// EVERY DOCUMENT OWNS ITS STYLESHEETS (2026-12-06, resize audit).
//
// The browser parses a linked stylesheet once per URL and hands the SAME
// parsed sheet — rules and the rule index built from them — to every
// same-origin document in the process that links it. In tabs mode that is
// the host and every tab's frame at once, all on `main-*.css`. The rule index
// is built for ONE document's media-query answers; the host and a tab's frame
// never agree on those (the frame is narrower by the rails and the panel), so
// each time one of them re-evaluates — every step of a window resize, a seam
// drag, a tab switch, a tab opening — the shared index is thrown away and
// rebuilt, and every OTHER document that links the sheet is told its rules
// changed. Each then recalculates the style of every element ("property
// registration": the sheet carries @property rules) and lays out its whole
// page again ("fonts changed": it carries @font-face rules) — hidden tabs
// included, pinned size or not (workspace-lib `holdFrameSize`).
//
// Measured on nine tabs, one real window resize step (Chrome trace,
// main thread): 37–53 ms before, 9–11 ms with each frame on its own copy.
//
// A sheet that is written to through the CSSOM stops being shared: the
// browser gives the writing document a private copy first (copy-on-write).
// So each document adds one empty rule to each linked sheet and takes it out
// again — nothing about the styles changes, and from then on its media
// queries are its own business. The copy costs about 3 ms for `main-*.css`,
// once per document.
//
// Inline <style> elements are never shared across documents, so they are
// left alone.

interface SheetLike {
  href: string | null;
  cssRules: { length: number };
  insertRule(rule: string, index?: number): number;
  deleteRule(index: number): void;
}

const NOOP_RULE = ".fused-own-sheet{}";
const owned = new WeakSet<object>();

/** Give this document its own copy of `sheet`. True when it is (now) owned;
 *  false for an inline sheet, or one that cannot be written yet (not loaded,
 *  or served from another origin). Safe to call again. */
export function ownSheet(sheet: SheetLike | null | undefined): boolean {
  if (!sheet || !sheet.href) return false;
  if (owned.has(sheet)) return true;
  try {
    const at = sheet.insertRule(NOOP_RULE, sheet.cssRules.length);
    sheet.deleteRule(at);
  } catch {
    return false;
  }
  owned.add(sheet);
  return true;
}

const isSheetLink = (node: unknown): node is HTMLLinkElement =>
  !!node &&
  (node as Element).tagName === "LINK" &&
  /(^|\s)stylesheet(\s|$)/i.test((node as HTMLLinkElement).rel || "");

/** Own every linked stylesheet of `doc`: the ones already there, and each one
 *  a lazy chunk links later (Vite appends its CSS to <head>). Returns the
 *  uninstall. */
export function installOwnStylesheets(doc: Document = document): () => void {
  const take = (link: HTMLLinkElement) => {
    if (ownSheet(link.sheet)) return;
    // Not loaded yet: its sheet exists from `load` on.
    link.addEventListener("load", () => ownSheet(link.sheet), { once: true });
  };
  doc.querySelectorAll("link").forEach((link) => {
    if (isSheetLink(link)) take(link);
  });
  if (typeof MutationObserver === "undefined" || !doc.head) return () => {};
  const mo = new MutationObserver((records) => {
    for (const record of records) {
      record.addedNodes.forEach((node) => {
        if (isSheetLink(node)) take(node);
      });
    }
  });
  mo.observe(doc.head, { childList: true });
  return () => mo.disconnect();
}
