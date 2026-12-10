// A `msg=` ANCHOR THAT ALSO NAMES THE WORDS TO LAND ON (D1608). The Tasks
// search's match lines open a chat at a turn (`uuid`), but Claude's matching
// text can sit far down a long reply under that turn — so the anchor may carry
// the matched words after a `~`, and the transcript centres the first place in
// the turn that says them. A record uuid never holds a `~`, so a plain anchor
// (every other caller's) reads exactly as before.

/** `uuid` plus the words to find in its turn, or `uuid` alone. */
export function joinAnchor(uuid: string, words: string): string {
  const w = words.trim();
  return uuid && w ? `${uuid}~${w}` : uuid;
}

/** The turn's uuid and the words to centre, "" when the anchor names none. */
export function splitAnchor(anchor: string): { uuid: string; words: string } {
  const at = anchor.indexOf("~");
  return at < 0 ? { uuid: anchor, words: "" } : { uuid: anchor.slice(0, at), words: anchor.slice(at + 1) };
}
