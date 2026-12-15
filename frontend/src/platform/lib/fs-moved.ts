// "A file or folder was just renamed or moved, by this document" (D1700).
// The server re-points every favourite that named the old path, so a
// document's copy of the bookmark tree is stale the moment the rename
// answers. api.ts `renameEntry` announces; the bookmark store listens
// (platform/lib/bookmarks `followFsMove`). Its own module so neither has to
// import the other for it.
export const FS_MOVED_EVENT = "fused:fs-moved";

export function announceFsMoved(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(FS_MOVED_EVENT));
}

export function onFsMoved(fn: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(FS_MOVED_EVENT, fn);
  return () => window.removeEventListener(FS_MOVED_EVENT, fn);
}
