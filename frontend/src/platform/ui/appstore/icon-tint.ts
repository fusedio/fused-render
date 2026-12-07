// The initials tile's two pure facts — which letters and which of the ten
// tints — for every surface that draws one: AppIcon (React) and the launcher
// view (plain DOM, two hosts; it must not pull React into the ⌥Space page's
// bundle). One copy, so a canvas or app wears the same colour everywhere.

/** Number of tint classes (`.as-tint-0` … in marketplace.css; `--lv-tint-0` …
 *  in the launcher's hosts). */
export const TINTS = 10;

/** Stable small hash (FNV-1a, then murmur3's finalizer to spread the low
 *  bits — plain FNV mod 10 clustered similar slugs like `local-*` onto one
 *  hue). The tile's hue must not change between reloads, so no Math.random
 *  and no object identity. */
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** "Local Chat" → "LC"; "overture-explorer" → "OE"; "py" → "PY"; one long
 *  word → its first two letters. */
export function initialsOf(name: string): string {
  const words = name
    .replace(/[_-]+/g, " ")
    .split(/\s+/)
    .map((w) => w.replace(/[^\p{L}\p{N}]/gu, ""))
    .filter(Boolean);
  if (words.length === 0) return "?";
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
}

export function tintIndex(seed: string): number {
  return hash(seed) % TINTS;
}
