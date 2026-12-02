// WHEN THE SWITCH QUESTION IS ASKED (SPEC §56 WS-51; owner, 2026-12-02) — the
// rule, apart from the modal that asks it (`SwitchRoundModal`) and the chat
// that holds it (`ClaudeChat`), so it is tested without a DOM.
//
// A round is on (comment mode armed, a walkthrough recording, or a comment
// round paused on a page with nothing to mark) and the reader LEFT the page:
// another tab is on screen, or the same tab now shows another page — a new
// file, an app, a canvas, a system page. Changing a file's VIEW in the same
// tab (Preview to Code) is not leaving it and asks nothing: the round goes on
// in the new view, whose notes keep their own pins. Asked ONCE per round:
// after "keep going" the round is multi-tab and later switches ask nothing;
// the round ending, or a new one started from the tools, asks again on its
// first switch. Nothing is stored: a reload starts unasked.
import type { AnnPage } from "../ann/types";

/** What the question is about: the tab switched to, whether it is a page with
 *  nothing to mark (a system page: Home, Settings, a folder listing…), and
 *  whether the round is a walkthrough. */
export interface SwitchAsk {
  label: string;
  system: boolean;
  voice: boolean;
}

export interface SwitchWatch {
  /** One look at the page on screen (every poll, and the moment the host says
   *  the tab moved). The question to ask now, or null. */
  look(page: AnnPage | null, round: { on: boolean; voice: boolean }): SwitchAsk | null;
  /** A round started from the tools, on `page`: its first switch asks. */
  fresh(page: AnnPage | null): void;
}

/**
 * WHICH PAGE A KEY IS, WHATEVER ITS VIEW: the page key without its `_mode`
 * (`_snapshot` stays — a commit is another document). A file's Preview and
 * its Code view are two page keys (their notes cannot share pins) and ONE
 * page: changing the view in the same tab is not "switching tabs", and asking
 * there was a question about a switch nobody made (owner, 2026-12-02: "it is
 * glitchy"). A key has one `?`, the query's (a `?` in a name stays encoded,
 * `annotatePageKey`).
 */
export function placeOf(key: string): string {
  const q = key.indexOf("?");
  if (q === -1) return key;
  const kept = key
    .slice(q + 1)
    .split("&")
    .filter((kv) => kv !== "" && kv !== "_mode" && !kv.startsWith("_mode="));
  return key.slice(0, q) + (kept.length ? "?" + kept.join("&") : "");
}

/** Where the reader is: the tab (when the host says) and the page in it. */
export interface PageSpot {
  tab: string | null;
  place: string;
}

export function spotOf(page: AnnPage): PageSpot {
  return { tab: page.tab ?? null, place: placeOf(page.key) };
}

/** The reader left `was` for `now`: another tab, or another page in the same
 *  tab. A host that names no tab is judged by the page alone. */
export function leftPage(was: PageSpot, now: PageSpot): boolean {
  if (was.tab !== null && now.tab !== null && was.tab !== now.tab) return true;
  return was.place !== now.place;
}

export function createSwitchWatch(): SwitchWatch {
  let last: PageSpot | null = null;
  let asked = false;
  return {
    look(page, round) {
      // No page for a beat (a frame mid-swap) is not a page: the last stands.
      if (!page) return null;
      const was = last;
      last = spotOf(page);
      // No round, nothing to ask — and the next round's first switch asks.
      if (!round.on) {
        asked = false;
        return null;
      }
      if (was === null || !leftPage(was, last) || asked) return null;
      asked = true;
      return { label: page.label || "another page", system: page.kind === "page", voice: round.voice };
    },
    fresh(page) {
      asked = false;
      if (page) last = spotOf(page);
    },
  };
}
