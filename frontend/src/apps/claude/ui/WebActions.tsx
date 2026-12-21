// QUICK ACTIONS ON A WEB TAB (SPEC §58 BT-21, D1748): one row of chips above
// the composer, inferred in the app from the page on the left and from what
// the person just did there (`GET /api/browser/actions`; no model call, no
// page text leaves the app until a chip is tapped). The panel home and a
// running chat on a web tab draw the same row. The look is the home
// composer's sample chips (`.home-composer-sample*`).
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowDownWideNarrow, Columns3, FileText, ListChecks, PenLine, Play, Search, ShoppingCart, Sparkles, Star, Tag } from "lucide-react";
import { getJson } from "@platform/lib/api";

export interface WebAction {
  label: string;
  icon: string;
  prompt: string;
}

/** The agents whose chats get the browser tools (agent.py: Claude's own
 *  roster, and `_write_mcp_config(browser=)` for the others, D1750). A chip
 *  asks for work in the tab, so an agent without them draws none. */
const BROWSER_TOOL_AGENTS: ReadonlySet<string> = new Set(["claude", "copilot", "cursor"]);

export function hasBrowserTools(backend: string): boolean {
  return BROWSER_TOOL_AGENTS.has(backend);
}

/** How often the row asks again while it is shown (the page or the
 *  person's last action may have changed). */
const POLL_MS = 2500;

const ICONS: Record<string, typeof FileText> = {
  summary: FileText,
  points: ListChecks,
  price: Tag,
  reviews: Star,
  compare: Columns3,
  cheapest: ArrowDownWideNarrow,
  form: PenLine,
  video: Play,
  search: Search,
  cart: ShoppingCart,
  expert: Sparkles,
};

/** The answer as plain rows; anything else is none. */
export function webActionsOf(data: unknown): WebAction[] {
  const rows = data && typeof data === "object" ? (data as { actions?: unknown }).actions : null;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is WebAction => !!r && typeof r.label === "string" && typeof r.prompt === "string")
    .slice(0, 4)
    .map((r) => ({ label: r.label, icon: typeof r.icon === "string" ? r.icon : "", prompt: r.prompt }));
}

/** The chips for the browser tab on screen while `on`; [] otherwise. The
 *  list only changes when its contents do, so a poll never re-renders the
 *  composer under the person's caret. A new `page` (the tab's site) drops
 *  the old chips at once, and so does a poll that fails: a chip is never
 *  one of another page's. */
export function useWebActions(on: boolean, page = ""): WebAction[] {
  const [actions, setActions] = useState<WebAction[]>([]);
  const last = useRef("[]");
  useEffect(() => {
    last.current = "[]";
    setActions([]);
    if (!on) return;
    let live = true;
    let timer = 0;
    const tick = async () => {
      if (document.visibilityState === "visible") {
        try {
          const next = webActionsOf(await getJson("/api/browser/actions"));
          const key = JSON.stringify(next);
          if (live && key !== last.current) {
            last.current = key;
            setActions(next);
          }
        } catch {
          if (live && last.current !== "[]") {
            last.current = "[]";
            setActions([]);
          }
        }
      }
      if (live) timer = window.setTimeout(tick, POLL_MS);
    };
    void tick();
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [on, page]);
  return actions;
}

/** The row: its height kept while on a web tab, so chips coming and going
 *  never move the composer. */
export function WebActionChips({ actions, disabled, onPick }: { actions: WebAction[]; disabled: boolean; onPick(a: WebAction): void }) {
  // A new set starts at its first (best) chip: the strip never keeps the
  // scroll of the set before it.
  const strip = useRef<HTMLDivElement | null>(null);
  const key = actions.map((a) => a.label).join("|");
  useLayoutEffect(() => {
    if (strip.current) strip.current.scrollLeft = 0;
  }, [key]);
  return (
    <div className="home-composer-samples c-web-actions" aria-label="Quick actions for this page">
      <div className="home-composer-sample-strip" ref={strip}>
        {actions.map((a) => {
          const Icon = ICONS[a.icon] ?? Sparkles;
          return (
            <button key={a.label} type="button" className="home-composer-sample" data-hint={a.label} disabled={disabled} onClick={() => onPick(a)}>
              <span className="home-composer-sample-glyph" aria-hidden="true">
                <Icon size={13} strokeWidth={2} />
              </span>
              {a.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}
