// Per-path view state — currently the directory listing's sort (?sort/&order).
// A folder remembers how it was last viewed, so returning to it (clicking in,
// a breadcrumb, the browser Back button, or a fresh URL) restores that folder's
// own state rather than inheriting the previous view's. Keyed by canonical fs
// path; the value is a query string INCLUDING its leading "?" (or "" = none).
//
// This is deliberately a plain path->search store, not a param-carry across
// navigation: two sibling folders keep independent sorts (Desktop by Modified,
// fused by Size) and neither leaks into the other.
//
// WHERE IT LIVES: the `viewState` field of the server-held layout document
// (ui-layout.ts, D1386), read synchronously off that module's cache. It was the
// localStorage key `fused-render:viewstate` until the desktop app's port walk
// (a new origin, so empty storage, on most relaunches) was found resetting every
// folder's sort; ui-layout.ts imports that key once. Bounded there to the
// newest 500 folders (the server's cap), which is why `setViewState` moves a
// re-set folder to the end.
import { getUiLayout, patchUiLayout } from "./ui-layout";

// A stored value → the map, VALIDATED rather than cast. This is the one door
// into the store, so it is the one place that can honour the
// Record<string, string> the rest of the file is written against.
//
// What is on the other side of that door was written by someone else: an older
// build of this app, the one-shot import of an old localStorage string, a
// hand-edited file. So it takes the old raw string as well as the document's
// object, and three shapes have to survive:
//   • not JSON at all              → {}
//   • JSON but not an object       → {}. `null` is the one that used to get
//     through, because the guard was on the RAW string being non-empty and
//     "null" is not empty; `Object.entries(null)` throws.
//   • an object with junk INSIDE   → the junk entries are dropped and the rest
//     kept, because one bad key must not cost a user every folder's sort. A
//     non-string would otherwise reach `new URLSearchParams(42)`, which parses
//     the number's string form as a query — silently, and as nonsense.
export function parseViewStateMap(raw: unknown): Record<string, string> {
  let parsed: unknown = raw;
  if (typeof raw === "string" || raw === null || raw === undefined) {
    try {
      parsed = raw ? JSON.parse(raw) : null;
    } catch {
      return {}; // malformed JSON — behave as empty
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const out: Record<string, string> = {};
  for (const [path, search] of Object.entries(parsed)) {
    if (typeof search === "string") out[path] = search;
  }
  return out;
}

function load(): Record<string, string> {
  return parseViewStateMap(getUiLayout().viewState);
}

// Saved search string for `path` ("" when nothing is stored). Carries a leading
// "?" so callers can hand it straight to urlForFsPath.
export function getViewState(path: string): string {
  return load()[path] || "";
}

// Persist (or, with an empty search, clear) the saved state for `path`. The
// patch SETS this one folder's entry (ui-layout.ts replays it onto the server's
// copy, so another window's folders are kept); delete-then-add moves the folder
// to the end, which is the "newest" end the document's 500 cap keeps.
export function setViewState(path: string, search: string): void {
  if ((getUiLayout().viewState?.[path] ?? "") === search) return;
  patchUiLayout((d) => {
    const map = { ...d.viewState };
    delete map[path];
    if (search) map[path] = search;
    return { ...d, viewState: map };
  });
}
