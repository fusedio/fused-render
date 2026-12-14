// D1642: the search scope switch, as Finder has it ("This Mac | <folder>").
// A search runs from the folder open (default) or from the home root — the one
// root the home page's "Search your files" box and the file index cover —
// which is the machine-wide search this app has. Pure helpers; the state lives
// in useListingSearch and the control in the results header (Listing.tsx).
// In S3 the switch reads "All S3 | <folder>": "All S3" is the S3 home
// (`s3://`, shell/S3Home.tsx), which searches every bucket, so the press
// goes there with the query instead of changing the root in place.
import { basename } from "@platform/lib/format";
import { REMOTE_HOME, isRemoteLocation, parseRemoteLocation } from "@platform/lib/remote";

export type SearchScope = "folder" | "global";

/** The root a search walks: the folder, or home when global (and home is known). */
export function searchRoot(folder: string, home: string | undefined, scope: SearchScope): string {
  return scope === "global" && home && !isRemoteLocation(folder) ? home : folder;
}

/**
 * Whether the switch is offered: in a bucket or a prefix of one (against all
 * of S3), and on this computer anywhere but home itself, where both options
 * would search the same tree.
 */
export function scopeSwitchOffered(folder: string, home: string | undefined): boolean {
  if (isRemoteLocation(folder)) return !!parseRemoteLocation(folder)?.bucket;
  if (!home) return false;
  return folder.replace(/\/+$/, "") !== home.replace(/\/+$/, "");
}

/** The global option's label: "This Mac" on a Mac, "This computer" elsewhere,
 *  "All S3" in S3. */
export function globalScopeLabel(mac: boolean, remote = false): string {
  if (remote) return "All S3";
  return mac ? "This Mac" : "This computer";
}

/** The folder option's label: the folder's own name (a bucket's at its root). */
export function folderScopeLabel(folder: string): string {
  return basename(folder) || folder;
}

/** "All S3" from an S3 folder: the S3 home, searching `query`, with the
 *  folder it came from as its `sel` (relative to `s3://`, as an upward hop
 *  names the folder it left), which the home's second chip leads back to. */
export function allS3Hop(folder: string, query: string): { to: string; isDir: true; q: string; sel: string | null } {
  const rel = folder.startsWith(REMOTE_HOME) ? folder.slice(REMOTE_HOME.length).replace(/\/+$/, "") : "";
  return { to: REMOTE_HOME, isDir: true, q: query, sel: rel || null };
}

/** The S3 home's way back: the folder an "All S3" press came from (the page's
 *  `sel`), and its chip's label. Null without one. */
export function s3HomeOrigin(sel: string | null): { url: string; label: string } | null {
  const rel = (sel ?? "").replace(/^\/+|\/+$/g, "");
  if (!rel) return null;
  const url = `${REMOTE_HOME}${rel}/`;
  return { url, label: folderScopeLabel(url) };
}
