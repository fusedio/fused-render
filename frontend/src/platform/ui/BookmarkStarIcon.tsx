// The bookmark star's glyph: outline at rest, filled once the view is
// bookmarked. One drawing for every bookmark star — the explorer path bar's
// (apps/explorer/Breadcrumb `BookmarkStar`) and the canvas sync strip's
// (apps/canvases/CanvasBookmarkStar) — so the two read as the same control.
//
// 14px, not the bars' usual 16px: this glyph's neighbour is 12px text, not
// another control, and at 16px it read as an oversized ornament. The button
// keeps its 24px box (`.bookmark-star-btn` padding absorbs the 2px). The
// half-pixel optical lift is a CSS nudge on `.bookmark-star-btn svg`.
//
// ONE WORDING FOR EVERY STAR (D1700): a star adds to, or removes from, the
// favourites — the explorer's path star, the canvas strip's, the /apps
// gallery card's and a task's (TaskStar) all say so in these words.
export const FAVOURITE_ADD_TITLE = "Add to favourites";
export const FAVOURITE_REMOVE_TITLE = "Remove from favourites";

export function BookmarkStarIcon({ filled }: { filled: boolean }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 1.8l1.9 3.9 4.3.6-3.1 3 .7 4.3L8 11.6l-3.8 2 .7-4.3-3.1-3 4.3-.6z" />
    </svg>
  );
}
