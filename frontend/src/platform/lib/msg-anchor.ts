// A `msg=` ANCHOR THAT ALSO NAMES THE WORDS TO LAND ON (D1608). The Tasks
// search opens a chat at a turn (`uuid`), but Claude's matching text can sit
// far down a long reply under that turn — so the anchor may carry the matched
// words after a `~`, and the transcript centres the first place in the turn
// that says them; and after the words, each search token behind a \u0001, which
// the transcript marks wherever that exchange says them. A record uuid never
// holds a `~` and a snippet never a control character, so a plain anchor
// (every other caller's) reads exactly as before.

const MARK_SEP = "\u0001";

/** `uuid` plus the words to find in its turn and the tokens to mark, or `uuid`
 *  alone. */
export function joinAnchor(uuid: string, words: string, marks: readonly string[] = []): string {
  const w = words.split(MARK_SEP).join("").trim();
  if (!uuid || !w) return uuid;
  const m = marks.map((t) => t.split(MARK_SEP).join("").trim()).filter(Boolean);
  return [`${uuid}~${w}`, ...m].join(MARK_SEP);
}

/** The turn's uuid, the words to centre ("" when the anchor names none), and
 *  the tokens to mark (none for a plain anchor). */
export function splitAnchor(anchor: string): { uuid: string; words: string; marks: string[] } {
  const at = anchor.indexOf("~");
  if (at < 0) return { uuid: anchor, words: "", marks: [] };
  const [words = "", ...marks] = anchor.slice(at + 1).split(MARK_SEP);
  return { uuid: anchor.slice(0, at), words, marks: marks.filter(Boolean) };
}

/** The event a page fires (on its own window and the top one) when its search
 *  clears: every chat drops the marks it drew for that search. */
export const SEARCH_CLEARED = "fused:search-cleared";

/** Say so: the page's search box has emptied. */
export function announceSearchCleared(): void {
  const wins = new Set<Window>([window]);
  try {
    if (window.top) wins.add(window.top);
  } catch {
    // a foreign top
  }
  for (const w of wins) w.dispatchEvent(new Event(SEARCH_CLEARED));
}
