// What is left of the explorer's sidebar bookmark tree (the expanded
// sidebar's Favourites section, gone with it): the fs path a bookmark targets,
// read by the bookmark cards (apps/explorer/BookmarkCards.tsx).
import { rootedFsPath, VIEW_PREFIX } from "@platform/lib/router";

// The fs path a bookmark targets, decoded from its explorer url (same rule as
// the hover card). Used for the tooltip. The bare legacy
// "/view/" prefix still decodes (bookmarks saved before the /explorer rename).
export function bookmarkFsPath(url: string): string {
  const qIdx = url.indexOf("?");
  const pathname = qIdx !== -1 ? url.slice(0, qIdx) : url;
  const prefix = [VIEW_PREFIX, "/view/"].find((p) => pathname.startsWith(p));
  return prefix
    ? rootedFsPath(pathname.slice(prefix.length).split("/").map(decodeURIComponent).join("/"))
    : pathname;
}
