// WHICH PAGE A NOTE IS ON (SPEC §56 WS-51).
//
// In every layout but one a chat's notes all point into ONE document — its own
// pane, or the host's content frame beside it — so "the target" and "the page
// the notes are on" are the same thing and no note says which page it is on.
// The workspace's panel chat is the exception: the page it marks is whatever
// the ACTIVE TAB shows, and the reader can mark one tab, switch, and mark
// another before sending. So there each note carries the page it was made on
// (`Annotation.page`), and every reader that resolves an anchor against the
// target asks these first: a note of another page draws no pin here, opens no
// editor at a spot here, and gets no badge on this page's picture.
//
// Pure, so the paint, the chips and the send ask the same question the same
// way.
import type { Annotation } from "./types";

/**
 * Is `note` a note of the page on screen?
 *
 * `paged` is whether the chat has pages at all (the host handed it an
 * `annotatePage` getter). Without one every note is on "the" page — exactly
 * today's behaviour. With one, a note that carries no page is a LEGACY note
 * (a bookmark written before pages existed) and belongs to whatever target
 * there is; a note that does carry one is on screen only while that page is.
 */
export function noteOnPage(
  note: Pick<Annotation, "page">,
  current: string | null,
  paged: boolean,
): boolean {
  if (!paged || note.page === undefined) return true;
  return note.page === current;
}

/**
 * THE SEND'S PER-PAGE SPLIT, in one place: the notes whose page is on screen
 * (they get today's badged overview and crops) and, grouped by page in order of
 * first appearance, every other page's.
 *
 * Stage 1 sends the `elsewhere` groups with no picture at all
 * (`ANN_OFFSCREEN_OTHER_PAGE`); a later stage replaces that with a picture
 * stored per page, and this grouping is what it will hang off.
 */
export function splitByPage<T extends Pick<Annotation, "page">>(
  notes: readonly T[],
  current: string | null,
  paged: boolean,
): { here: T[]; elsewhere: Map<string, T[]> } {
  const here: T[] = [];
  const elsewhere = new Map<string, T[]>();
  for (const n of notes) {
    if (noteOnPage(n, current, paged)) {
      here.push(n);
      continue;
    }
    const key = n.page as string;
    const group = elsewhere.get(key);
    if (group) group.push(n);
    else elsewhere.set(key, [n]);
  }
  return { here, elsewhere };
}

/**
 * WHICH PAGE A KEY IS, WHATEVER ITS VIEW: the page key without its `_mode`
 * (`_snapshot` stays — a commit is another document). A file's Preview and its
 * Code view are two page keys (their notes cannot share pins) and ONE page: a
 * view switch in one tab is not leaving it (`ui/switch-ask`), and a chip of the
 * other view names the view. A key has one `?`, the query's (a `?` in a name
 * stays encoded — the host's `annotatePageKey`, which spells this rule once
 * more as `annotatePlaceKey` for the tabs' counts).
 */
export function placeOf(key: string): string {
  const q = key.indexOf("?");
  if (q === -1) return key;
  const kept = key
    .slice(q + 1)
    .split("&")
    .filter((kv) => kv !== "" && kv !== "_mode" && !kv.startsWith("_mode="));
  return key.slice(0, q) + (kept.length ? "?" + kept.join("&") : "");
}

/** What a chip says about the page its note is on: the page's label while that
 *  page is NOT the one on screen, else nothing (a chip of the page you are
 *  looking at needs no caption). */
export function chipPageLabel(
  note: Pick<Annotation, "page" | "pageLabel" | "pagePath" | "pageMode">,
  current: string | null,
  paged: boolean,
): string | null {
  if (noteOnPage(note, current, paged)) return null;
  // ANOTHER VIEW OF THE PAGE ON SCREEN (its Code view while the Preview
  // shows): the page's own name would read as "this page", so the chip names
  // the view instead.
  if (current !== null && note.page !== undefined && placeOf(note.page) === placeOf(current)) {
    const mode = (note.pageMode || "").trim();
    return mode ? mode + " view" : "another view";
  }
  const label = (note.pageLabel || "").trim();
  if (label) return label;
  const path = note.pagePath || "";
  return path.split("/").filter(Boolean).pop() || "another page";
}
