// THE PENDING NOTES' CHIPS (T:6963-7030), which ride the attachment tray as its
// children (`ui/AttachTray`'s `children` slot).
//
// The SAME pill a screenshot's chip is, because both are things this message is
// about to carry and both come off with the same ✕ — one row reading "what is
// attached" rather than two features that happen to be neighbours (T:927).
//
// AND THE SAME PILL MEANS THE SAME MARKUP (P3R1-2). It shared the outer
// `.c-annchip` and nothing else: a bare `<button>` for the ✕, which took the UA
// button chrome and drew a bordered box beside a borderless one, and a
// `.c-annchip-txt` of its own that sat outside `.c-chip-door` — so the badge and
// the words were two flex items rather than one, with no shared inset, and the
// pill's hover lit nothing (owner, 2026-09-10: "misaligned, bordered ✕"). The
// chip now renders the attachment chip's exact three-part shape — `.c-chip-door`
// carrying the glyph slot (`.c-pinlbl`) and the words (`.c-txt`), with
// `.c-chip-x` as its only sibling — so one stylesheet block dresses both kinds
// and the two cannot drift again. The glyph slot is where the attachment chip
// puts its lucide icon; here it holds the pin's own letter, and the crosshair
// before it for a point note.
//
// T has TWO chip rows, one above each composer, "because one node can't be in
// both" (T:7036). React has no such problem: this is one component rendered
// wherever the tray is, and the home and chat composers each get their own
// instance of the tray.
import type { Annotation } from "./types";
import { labelFor } from "./geometry";
import { chipPageLabel } from "./pages";

export interface AnnChipItem {
  note: Annotation;
  /** The badge letter, off the note's index in the WHOLE list — the same letter
   *  the pin wears and the send stamps into `label` (T:6993). */
  label: string;
  /** A point note's chip leads with the crosshair glyph, so the two kinds read
   *  apart in the pending row without opening either. */
  point: boolean;
  /** The page the note is on, while that page is NOT the one on screen (SPEC
   *  §56 WS-51) — its pin is not drawn here, so the chip says where it is. */
  pageLabel?: string;
}

/** What a chip of another page asks the host to show (SPEC §56 WS-51). */
export interface AnnShowPage {
  key: string;
  /** The note's own `pageUrl`, for the host to open when no tab shows the
   *  page any more; null for a note written without one. */
  url: string | null;
}

/** T:6993 — the chips are the PENDING notes, labelled by their position in the
 *  whole list so a letter never changes when a sent note is dropped.
 *
 *  `page` is the page on screen, for a chat with pages (`ann/pages`): a chip
 *  of another page's note carries that page's label. Omitted: no page labels,
 *  exactly as before pages. */
export function chipsOf(
  list: readonly Annotation[],
  page?: { current: string | null },
): AnnChipItem[] {
  const out: AnnChipItem[] = [];
  list.forEach((note, i) => {
    if (note.sent) return;
    const item: AnnChipItem = { note, label: labelFor(i), point: note.kind === "point" };
    const where = page ? chipPageLabel(note, page.current, true) : null;
    if (where) item.pageLabel = where;
    out.push(item);
  });
  return out;
}

export interface AnnChipsProps {
  items: readonly AnnChipItem[];
  /** T:6981 — the popover belongs beside the element the note is about, so the
   *  coordinator resolves that element in the TARGET document and places the
   *  card at its rect: the same coordinates a click on the pin would produce. */
  onEdit(note: Annotation): void;
  /** T:7003 — and if this note's editor is open, close it first, or the popover
   *  lingers with the editor pointing at a deleted id. */
  onRemove(note: Annotation): void;
  /**
   * A CHIP OF ANOTHER PAGE IS A DOOR TO THAT PAGE (SPEC §56 WS-51): its anchors
   * name a document that is not on screen, so there is nothing to edit in
   * place — pressing it asks the host to show the page. Once the page is the
   * one on screen the chip has no `pageLabel` and edits as before. Omitted:
   * the chip edits as it always did.
   */
  onShowPage?(page: AnnShowPage): void;
}

export function AnnChips({ items, onEdit, onRemove, onShowPage }: AnnChipsProps) {
  return (
    <>
      {items.map((c) => {
        const door = !!(c.pageLabel && onShowPage);
        return (
          <div className="c-annchip" key={c.note.id}>
            {/* THE WHOLE PILL IS THE DOOR, as it is for an attachment: the badge
                and the words are one `<button>` filling the chip, so the part a
                pointer actually lands on is the part that opens the editor. */}
            <button
              type="button"
              className="c-chip-door"
              title={
                door
                  ? c.note.content + " — on " + c.pageLabel + ", click to show it"
                  : (c.pageLabel ? "On " + c.pageLabel + ": " : "") + c.note.content + " — click to edit"
              }
              // THE NOTE'S WORDS ARE IN THE NAME (Bugbot, PR #1074): an
              // `aria-label` REPLACES the accessible name, so the letter alone
              // left a reader hearing "Note A — click to edit" for every chip in
              // the row with no way to tell them apart. The attachment chip puts
              // its identifying `alt` in the same string for the same reason; the
              // badge letter is the label, not the content.
              aria-label={
                "Note " +
                c.label +
                (c.pageLabel ? " on " + c.pageLabel : "") +
                ": " +
                c.note.content +
                (door ? " — click to show that page" : " — click to edit")
              }
              onClick={() =>
                door && onShowPage
                  ? onShowPage({ key: c.note.page ?? "", url: c.note.pageUrl ?? null })
                  : onEdit(c.note)
              }
            >
              <span className="c-pinlbl">{(c.point ? "⌖" : "") + c.label}</span>
              {/* ANOTHER PAGE'S NOTE says which page, as small leading text
                  inside the same door — the pill keeps its exact three-part
                  markup (header above). */}
              {c.pageLabel ? <span className="c-annchip-page">{c.pageLabel}</span> : null}
              <span className="c-txt">{c.note.content}</span>
            </button>
            <button
              type="button"
              className="c-chip-x"
              aria-label={"Remove note " + c.label}
              onClick={() => onRemove(c.note)}
            >
              ✕
            </button>
          </div>
        );
      })}
    </>
  );
}

export default AnnChips;
