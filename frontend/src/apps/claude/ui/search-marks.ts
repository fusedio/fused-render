// THE TASKS SEARCH'S MARKS, INSIDE THE CHAT (D1608). A chat opened from a
// search lands on the matching message; the search's tokens are then marked
// wherever that exchange says them, in the page's `.search-mark` look
// (chat.css `::highlight(fused-search)`). Drawn with the CSS Custom Highlight
// API — ranges over the rendered text, nothing inserted into the DOM React
// owns — so a re-render can never fight the marks, and an engine without the
// API simply lands unmarked.
//
// One registry entry per document; each transcript holds its own ranges
// (`owner`), so a wall of chats (the Cards view) marks each one.

export { SEARCH_CLEARED } from "@platform/lib/msg-anchor";

const NAME = "fused-search";
/** Enough for a long exchange; past it a common token is noise. */
const MAX_RANGES = 400;

const owners = new Map<object, { doc: Document; ranges: Range[] }>();

function publish(doc: Document): void {
  const win = doc.defaultView as unknown as {
    Highlight?: new (...ranges: Range[]) => object;
    CSS?: { highlights?: { set(name: string, h: object): unknown; delete(name: string): unknown } };
  } | null;
  const registry = win?.CSS?.highlights;
  if (!registry || !win?.Highlight) return;
  const ranges = [...owners.values()].filter((o) => o.doc === doc).flatMap((o) => o.ranges);
  if (ranges.length) registry.set(NAME, new win.Highlight(...ranges));
  else registry.delete(NAME);
}

/** Mark every place `tokens` (folded, lower-case) occur in `from` and its
 *  siblings up to the next typed turn (`.turn[data-msg]`): the landed exchange,
 *  its opened fold included. Replaces this owner's earlier marks. */
export function markExchange(owner: object, from: HTMLElement, tokens: readonly string[]): void {
  const doc = from.ownerDocument;
  const want = [...new Set(tokens.map((t) => t.toLowerCase()).filter((t) => t.length > 0))];
  const ranges: Range[] = [];
  for (let el: Element | null = from; el && ranges.length < MAX_RANGES; el = el.nextElementSibling) {
    if (el !== from && el.matches(".turn[data-msg]")) break;
    const walk = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n && ranges.length < MAX_RANGES; n = walk.nextNode()) {
      const text = (n.nodeValue ?? "").toLowerCase();
      for (const t of want) {
        for (let at = text.indexOf(t); at >= 0 && ranges.length < MAX_RANGES; at = text.indexOf(t, at + t.length)) {
          const r = doc.createRange();
          r.setStart(n, at);
          r.setEnd(n, at + t.length);
          ranges.push(r);
        }
      }
    }
  }
  owners.set(owner, { doc, ranges });
  publish(doc);
}

/** Drop this owner's marks. */
export function clearMarks(owner: object): void {
  const held = owners.get(owner);
  if (!held) return;
  owners.delete(owner);
  publish(held.doc);
}
