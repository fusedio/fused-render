// D1642: the search scope switch, as Finder has it ("This Mac | <folder>").
// A search runs from the folder open (default) or from the home root — the one
// root the home page's "Search your files" box and the file index cover —
// which is the machine-wide search this app has. Pure helpers; the state lives
// in useListingSearch and the control in the results header (Listing.tsx).
import { isRemoteLocation } from "@platform/lib/remote";

export type SearchScope = "folder" | "global";

/** The root a search walks: the folder, or home when global (and home is known). */
export function searchRoot(folder: string, home: string | undefined, scope: SearchScope): string {
  return scope === "global" && home && !isRemoteLocation(folder) ? home : folder;
}

/**
 * Whether the switch is offered: not on a remote location (no machine-wide
 * search there), and not while standing in home itself, where both options
 * would search the same tree.
 */
export function scopeSwitchOffered(folder: string, home: string | undefined): boolean {
  if (!home || isRemoteLocation(folder)) return false;
  return folder.replace(/\/+$/, "") !== home.replace(/\/+$/, "");
}

/** The global option's label: "This Mac" on a Mac, "This computer" elsewhere. */
export function globalScopeLabel(mac: boolean): string {
  return mac ? "This Mac" : "This computer";
}
