// The canvas bookmark follows the canvas across node selection and view changes.
import { useRef } from "react";
import { addBookmark, allBookmarks, deleteBookmark, splitBookmarkUrl } from "@platform/lib/bookmarks";
import { notifyBookmarksChanged, useBookmarksVersion } from "@platform/lib/hooks";
import { BookmarkStarIcon, FAVOURITE_ADD_TITLE, FAVOURITE_REMOVE_TITLE } from "@platform/ui/BookmarkStarIcon";
import { canvasWorkspacePath, type WorkbenchEnv } from "./api";

export function CanvasBookmarkStar({ env, name }: { env: WorkbenchEnv; name: string }) {
  useBookmarksVersion();
  // One write at a time: a second press while the first is on the wire
  // would add a duplicate (or delete what is already going).
  const busyRef = useRef(false);
  const path = canvasWorkspacePath(env, name);
  const matching = allBookmarks().filter((b) => splitBookmarkUrl(b.url).pathname === path);
  const starred = matching.length > 0;
  // The one star wording (D1700), as the explorer's and the gallery's.
  const action = starred ? FAVOURITE_REMOVE_TITLE : FAVOURITE_ADD_TITLE;

  const onToggle = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    try {
      if (starred) {
        for (const b of matching) await deleteBookmark(b.id);
      } else {
        await addBookmark(name, path);
      }
    } finally {
      busyRef.current = false;
      notifyBookmarksChanged();
    }
  };

  return (
    <button
      id="bookmark-btn"
      type="button"
      className={"bookmark-star-btn" + (starred ? " active" : "")}
      title={action}
      aria-label={action}
      aria-pressed={starred}
      onClick={(e) => {
        e.stopPropagation();
        // A failed write leaves the store as it was; the star re-reads it.
        onToggle().catch(() => undefined);
      }}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <BookmarkStarIcon filled={starred} />
    </button>
  );
}
