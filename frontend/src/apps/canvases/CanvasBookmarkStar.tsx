// THE CANVAS'S BOOKMARK STAR (Akshil, 2026-12-08: "instead of that let's
// have the fav star, basically you can bookmark your canvas"): at the sync
// strip's right end, where the four leg dots stood (they moved beside the
// Sync log's title, SyncDrawer). The explorer path bar's star in look and
// store (`.bookmark-star-btn`, platform/lib/bookmarks), but it bookmarks the
// CANVAS, not the URL on screen: the page writes the selected node into its
// own query (`node=`, `node_file=`), and a star keyed on the whole URL would
// empty on every node click. So the bookmark is the bare canvas page
// (`/canvases/<env>/<name>`), and any bookmark on that page — whatever its
// query — fills the star; pressing a filled star removes them all.
import { useRef } from "react";
import { addBookmark, allBookmarks, deleteBookmark, splitBookmarkUrl } from "@platform/lib/bookmarks";
import { notifyBookmarksChanged, useBookmarksVersion } from "@platform/lib/hooks";
import { BookmarkStarIcon } from "@platform/ui/BookmarkStarIcon";
import { canvasWorkspacePath, type WorkbenchEnv } from "./api";

export function CanvasBookmarkStar({ env, name }: { env: WorkbenchEnv; name: string }) {
  useBookmarksVersion();
  // One write at a time: a second press while the first is on the wire
  // would add a duplicate (or delete what is already going).
  const busyRef = useRef(false);
  const path = canvasWorkspacePath(env, name);
  const matching = allBookmarks().filter((b) => splitBookmarkUrl(b.url).pathname === path);
  const starred = matching.length > 0;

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
      type="button"
      className={"bookmark-star-btn" + (starred ? " active" : "")}
      title={starred ? "Remove bookmark" : "Bookmark this canvas"}
      aria-label={starred ? "Remove bookmark" : "Bookmark this canvas"}
      aria-pressed={starred}
      // Inside the strip, which is itself a button (it opens the log): the
      // press and its keys stay with the star.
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
