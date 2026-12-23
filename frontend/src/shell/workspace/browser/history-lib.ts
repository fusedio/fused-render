// A BROWSER PROFILE'S HISTORY, THE PURE HALF (D1743, SPEC §58 BT-17): the
// History page's address, its day groups, its time words, Clear browsing
// data's ranges, ⌘Y, and which open tabs the address field may offer
// ("Switch to tab": only the tab's own profile's). DOM-free, for its test.
import { isProfileId } from "@platform/lib/browser-native";
import { BROWSER_PAGE, tabProfile } from "./browser-lib";

/** The shell page a profile's History tab holds. NOT `/browser` (a web
 *  tab's page, workspace-lib `isBrowserUrl`): it is the app's own page. */
export const HISTORY_PAGE = "/browser-history";

/** The History page of `profile`. */
export function historyPageUrl(profile: string): string {
  return HISTORY_PAGE + (isProfileId(profile) ? "?profile=" + profile : "");
}

/** The profile a History page url names, or null. */
export function historyProfileOf(url: string): string | null {
  try {
    const u = new URL(url, "http://x.invalid");
    if (u.pathname !== HISTORY_PAGE) return null;
    const id = u.searchParams.get("profile");
    return isProfileId(id) ? id : null;
  } catch {
    return null;
  }
}

/** The tab's title: "History · Work". */
export function historyTitle(profileName: string | null | undefined): string {
  return profileName ? `History · ${profileName}` : "History";
}

/** ⌘Y (Ctrl+Y off a Mac, `mod` the platform's primary key held): the
 *  shown browser tab's profile's History page, as Chrome. By physical key too. */
export function isHistoryKey(
  e: { key: string; code: string; altKey: boolean; shiftKey: boolean; repeat?: boolean; isComposing?: boolean },
  mod: boolean,
): boolean {
  return !e.isComposing && !e.repeat && !e.shiftKey && !e.altKey && mod && (e.code === "KeyY" || e.key.toLowerCase() === "y");
}

/** "Switch to tab" rows: every tab that is not a web tab, and the web tabs of
 *  `profile` (a tab naming none is `defaultId`'s). No profile (profiles off):
 *  every tab, as before. */
export function tabsOfProfile<T extends { url: string }>(tabs: readonly T[], profile: string | null, defaultId: string | null): T[] {
  if (!profile) return [...tabs];
  return tabs.filter((t) => !isWebTabUrl(t.url) || tabProfile(t.url, defaultId) === profile);
}

function isWebTabUrl(url: string): boolean {
  try {
    return new URL(url, "http://x.invalid").pathname === BROWSER_PAGE;
  } catch {
    return false;
  }
}

/** A browser profile's old site file (`*.fusedsite`, D1742): never an
 *  address-field row (D1743) — a site is its own profile's history rows, and
 *  another profile's file would leak across profiles. The server leaves these
 *  and site folders out (`launcher.py` view=address). */
export function isSiteFileRow(r: { kind?: string | null; path?: string | null }): boolean {
  return r.kind === "file" && !!r.path && r.path.toLowerCase().endsWith(".fusedsite");
}

// ---- Clear browsing data ---------------------------------------------------------

export type ClearRange = "hour" | "day" | "week" | "month" | "all";

export const CLEAR_RANGES: readonly { id: ClearRange; label: string }[] = [
  { id: "hour", label: "Last hour" },
  { id: "day", label: "Last 24 hours" },
  { id: "week", label: "Last 7 days" },
  { id: "month", label: "Last 4 weeks" },
  { id: "all", label: "All time" },
];

const RANGE_S: Record<Exclude<ClearRange, "all">, number> = {
  hour: 3600,
  day: 24 * 3600,
  week: 7 * 24 * 3600,
  month: 28 * 24 * 3600,
};

/** The `since` a range clears from (unix seconds), null for all time. */
export function sinceOf(range: ClearRange, nowS: number): number | null {
  return range === "all" ? null : Math.floor(nowS - RANGE_S[range]);
}

// ---- the list ---------------------------------------------------------------------

export interface DayGroup<T> {
  /** The day's local midnight (ms), its key. */
  day: number;
  label: string;
  rows: T[];
}

function midnight(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** A day's heading: "Today", "Yesterday", else "Monday, 14 December" (the
 *  year too when it is not this one). */
export function dayLabel(dayMs: number, nowMs: number, locale?: string): string {
  const today = midnight(nowMs);
  if (dayMs === today) return "Today";
  const yesterday = midnight(today - 12 * 3600 * 1000);
  if (dayMs === yesterday) return "Yesterday";
  const d = new Date(dayMs);
  const sameYear = d.getFullYear() === new Date(nowMs).getFullYear();
  return d.toLocaleDateString(locale, { weekday: "long", day: "numeric", month: "long", ...(sameYear ? {} : { year: "numeric" }) });
}

/** Rows (newest first, `last` in unix seconds) grouped by local day, in
 *  order. */
export function groupByDay<T extends { last: number }>(rows: readonly T[], nowMs: number, locale?: string): DayGroup<T>[] {
  const out: DayGroup<T>[] = [];
  for (const r of rows) {
    const day = midnight(r.last * 1000);
    let g = out[out.length - 1];
    if (!g || g.day !== day) {
      g = { day, label: dayLabel(day, nowMs, locale), rows: [] };
      out.push(g);
    }
    g.rows.push(r);
  }
  return out;
}

/** A row's time of day ("14:05" or "2:05 PM", the reader's locale). */
export function timeLabel(lastS: number, locale?: string): string {
  return new Date(lastS * 1000).toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
}

/** Rows appended from the next page, one per address (a page edge may
 *  repeat a row seen in the same second). */
export function appendPage<T extends { url: string }>(have: readonly T[], more: readonly T[]): T[] {
  const seen = new Set(have.map((r) => r.url));
  return [...have, ...more.filter((r) => !seen.has(r.url) && (seen.add(r.url), true))];
}

/** A web address as the list shows it: no scheme, no trailing slash alone. */
export function shownAddress(url: string): string {
  return url.replace(/^https?:\/\//i, "").replace(/^([^/?#]+)\/$/, "$1");
}
