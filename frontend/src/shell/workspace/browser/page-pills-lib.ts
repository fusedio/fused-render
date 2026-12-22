// THE SUGGESTION PILLS ON A BROWSER TAB'S PAGE, THE PURE PART (SPEC §58
// BT-29, D1784): when the stack shows at all, which key a dismissal is kept
// under (the site, or a new tab's start page), where on the slot it sits,
// and when it folds to its handle.

/** Folded to its handle after this long without the pointer on it. */
export const COLLAPSE_MS = 4000;
/** A leave this soon followed by an enter (a gap between pills) is none. */
export const LEAVE_MS = 350;
/** Below this slot width the stack stays a handle until hovered. */
export const NARROW_SLOT_PX = 520;
/** Its distance from the slot's right edge. */
export const EDGE_PX = 12;
/** Where the session's dismissals are kept (the window's session storage,
 *  shared by its tab frames: same origin, same top-level window). */
export const DISMISS_STORAGE_KEY = "fused:page-pills-hidden";

/** Does the stack show? Never while the panel is open (its pill row is the
 *  one place then), the page is in full screen, the tab's site (or start
 *  page) was dismissed this session, the preference or the browser api is
 *  off, or there are no pills. */
export function pagePillsShown(s: {
  on: boolean;
  panelOpen: boolean;
  fullscreen: boolean;
  dismissed: boolean;
  count: number;
}): boolean {
  return s.on && !s.panelOpen && !s.fullscreen && !s.dismissed && s.count > 0;
}

/** Should the stack ask for pills at all (the hook polls only then)? */
export function pagePillsAsk(s: { on: boolean; panelOpen: boolean; fullscreen: boolean; dismissed: boolean }): boolean {
  return s.on && !s.panelOpen && !s.fullscreen && !s.dismissed;
}

/** The key a dismissal is kept under: "start" for a start page, else the
 *  web address's host without `www.`; "" for no page. */
export function dismissKey(url: string | null, start: boolean): string {
  if (start) return "start";
  if (!url) return "";
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return u.hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

interface KeyStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function readDismissed(store: KeyStore | null): Set<string> {
  if (!store) return new Set();
  try {
    const raw = JSON.parse(store.getItem(DISMISS_STORAGE_KEY) || "[]");
    return new Set(Array.isArray(raw) ? raw.filter((k): k is string => typeof k === "string") : []);
  } catch {
    return new Set();
  }
}

export function addDismissed(store: KeyStore | null, key: string): Set<string> {
  const next = readDismissed(store);
  if (!key) return next;
  next.add(key);
  try {
    store?.setItem(DISMISS_STORAGE_KEY, JSON.stringify(Array.from(next).slice(-200)));
  } catch {
    /* storage full or blocked: the dismissal holds for this page only */
  }
  return next;
}

/** The stack's anchor in the page's viewport from the slot's rect: right
 *  edge, vertically centred. */
export function stackAnchor(slot: { left: number; top: number; width: number; height: number }, viewportWidth: number): { top: number; right: number } {
  return { top: Math.round(slot.top + slot.height / 2), right: Math.max(0, Math.round(viewportWidth - (slot.left + slot.width) + EDGE_PX)) };
}

/** A new pill from a call leads the stack: it unfolds again, once per lead. */
export function unfoldsFor(lead: { label: string; source: string } | undefined, lastLead: string): boolean {
  return !!lead && lead.source === "call" && lead.label !== lastLead;
}
