/** WHERE A LONG NAME IS CUT (D1689; Akshil, 2026-12-15: "if it has long
 *  names i can't make them out"): in the MIDDLE — names that differ, differ at
 *  the end (`_satellite`, `_v2.html`), so the end stays whole and the start
 *  gives width. The tail starts at a word break (`_ - . space`) 4–12 letters
 *  from the end, the longest such; else it is the last six. A name up to
 *  `cutFrom` letters is not split. Shared by the place tags (shell
 *  PlaceTags `MidName`) and the rail ring's hover row (hints.ts). */
export function midSplit(name: string, cutFrom = 14): [string, string] {
  if (name.length <= cutFrom) return [name, ""];
  let cut = -1;
  for (let i = name.length - 12; i <= name.length - 4; i += 1) {
    if (i > 0 && /[_\-.\s]/.test(name[i]!)) {
      cut = i;
      break;
    }
  }
  if (cut === -1) cut = name.length - 6;
  return [name.slice(0, cut), name.slice(cut)];
}

/** A WEB CHAT'S SITE IS WHOLE OR GONE (D1742): its tag is cut only past
 *  this many letters; a host that is not long stays whole, and a pill that
 *  holds it with its profile drops it before it would cut it. */
export const SITE_CUT_FROM = 24;
