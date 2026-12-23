// SUGGESTION PILLS, THE PURE PART (SPEC §58 BT-25, D1780): what the server's
// answer becomes, what a page is (its pills never outlive it), and the one
// rule that keeps the row still under the pointer — while it is hovered or
// focused, a new answer only APPENDS what it adds; it reorders or drops
// nothing until the row is let go.

export interface Pill {
  label: string;
  icon: string;
  prompt: string;
  /** Where it came from: habit, chats, usual, kind, model, person, expert, live, call. */
  source: string;
  /** A short text shown on hover: a call's suggested answer (D1782). */
  detail?: string;
}

/** What the panel asks pills for: a web tab's page, or a new chat with no
 *  site (`url` ""; `profile` null = every profile). */
export interface PillTarget {
  url: string;
  profile: string | null;
  /** The tab is its start page: a new chat's pills. */
  start: boolean;
  /** The site the tab is on (its file's key), null with none. */
  site: string | null;
}

/** The agents whose chats have the browser tools (D1765, D1814): only their
 *  chats draw pills, as only they could act on one. */
const BROWSER_TOOL_AGENTS: ReadonlySet<string> = new Set(["claude", "copilot", "cursor", "codex", "gemini", "opencode"]);

export function hasBrowserTools(backend: string): boolean {
  return BROWSER_TOOL_AGENTS.has(backend);
}

/** At most this many from one answer; while held, appends stop here. */
export const MAX_SHOWN = 5;
export const MAX_HELD = 8;

/** The answer as plain pills; anything else is none. */
export function pillsOf(data: unknown): Pill[] {
  const rows = data && typeof data === "object" ? (data as { pills?: unknown }).pills : null;
  if (!Array.isArray(rows)) return [];
  const out: Pill[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    if (!r || typeof r !== "object") continue;
    const { label, prompt, icon, source, detail } = r as Record<string, unknown>;
    if (typeof label !== "string" || !label.trim() || typeof prompt !== "string" || !prompt.trim()) continue;
    const k = label.toLocaleLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({
      label,
      prompt,
      icon: typeof icon === "string" ? icon : "",
      source: typeof source === "string" ? source : "",
      ...(typeof detail === "string" && detail.trim() ? { detail: detail.slice(0, 300) } : {}),
    });
    if (out.length >= MAX_SHOWN) break;
  }
  return out;
}

/** The address's host, for the page's identity only (the server owns the
 *  site key): known the moment the tab's address is, before the site's file
 *  is, so the row asks once per page, not again when the file arrives. */
function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** The page a row belongs to: a new key drops the old pills at once (a pill
 *  is never another page's). "" = no row. A path change on the same site
 *  keeps the key: the next answer replaces the row (unless held). */
export function pillsKey(t: PillTarget | null): string {
  if (!t) return "";
  return [t.profile ?? "*", t.start ? "start" : hostOf(t.url) || t.site || ""].join("|");
}

/** Patterns change slowly; a site's page and the person's actions on it do not. */
export function pillsPollMs(t: PillTarget): number {
  return onSite(t) ? 2500 : 20000;
}

/** The target is a site's page (not a new chat's pills). */
export function onSite(t: PillTarget): boolean {
  return !t.start && !!(t.site || hostOf(t.url));
}

/** The server is asking the model for this page's pills: ask again soon. */
export const REFINING_POLL_MS = 700;

export function refiningOf(data: unknown): boolean {
  return !!data && typeof data === "object" && (data as { refining?: unknown }).refining === true;
}

/** The server says the page is a sign-in page (D1784). */
export function signinOf(data: unknown): boolean {
  return !!data && typeof data === "object" && (data as { signin?: unknown }).signin === true;
}

export function pillsUrl(t: PillTarget, live: boolean): string {
  const q = new URLSearchParams();
  if (t.url) q.set("url", t.url);
  if (t.profile) q.set("profile", t.profile);
  if (t.start) q.set("start", "1");
  if (live) q.set("live", "1");
  const s = q.toString();
  return "/api/browser/pills" + (s ? "?" + s : "");
}

export function samePills(a: Pill[], b: Pill[]): boolean {
  return a.length === b.length && a.every((p, i) => p.label === b[i].label && p.prompt === b[i].prompt && p.icon === b[i].icon && p.detail === b[i].detail);
}

/** What the row shows after an answer: the answer itself, or — while the
 *  row is held (hovered or focused) — what it shows now plus the answer's
 *  new pills at the end, never past MAX_HELD. */
export function settlePills(shown: Pill[], next: Pill[], held: boolean): Pill[] {
  if (!held) return next.slice(0, MAX_SHOWN);
  const have = new Set(shown.map((p) => p.label.toLocaleLowerCase()));
  const out = shown.slice();
  for (const p of next) {
    if (out.length >= MAX_HELD) break;
    if (have.has(p.label.toLocaleLowerCase())) continue;
    have.add(p.label.toLocaleLowerCase());
    out.push(p);
  }
  return out;
}

/** The panel's target from the web tab its chat stands on, or — on a new
 *  chat's home in the panel with no web tab — a new chat's. */
export function pillTargetOf(
  web: { url?: string | null; profile: string | null; start?: boolean; site: string | null } | null,
  newChatHere: boolean,
): PillTarget | null {
  if (web) return { url: web.url ?? "", profile: web.profile, start: !!web.start, site: web.start ? null : web.site };
  return newChatHere ? { url: "", profile: null, start: false, site: null } : null;
}

/** Which edges of the strip have more beyond them: "start", "end", "both" or "". */
export function fadeOf(left: number, width: number, total: number): string {
  const start = left > 1;
  const end = left + width < total - 1;
  return start && end ? "both" : start ? "start" : end ? "end" : "";
}
