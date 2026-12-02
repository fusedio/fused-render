// WHEN THE SWITCH QUESTION IS ASKED (SPEC §56 WS-51; owner, 2026-12-02) — the
// rule, apart from the modal that asks it (`SwitchRoundModal`) and the chat
// that holds it (`ClaudeChat`), so it is tested without a DOM.
//
// A round is on (comment mode armed, a walkthrough recording, or a comment
// round paused on a page with nothing to mark) and the page on screen became
// ANOTHER page — a tab switch, a new tab, the tab navigating. Asked ONCE per
// round: after "keep going" the round is multi-tab and later switches ask
// nothing; the round ending, or a new one started from the tools, asks again
// on its first switch. Nothing is stored: a reload starts unasked.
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
  /** A round started from the tools, on page `key`: its first switch asks. */
  fresh(key: string | null): void;
}

export function createSwitchWatch(): SwitchWatch {
  let last: string | null = null;
  let asked = false;
  return {
    look(page, round) {
      // No page for a beat (a frame mid-swap) is not a page: the last stands.
      if (!page) return null;
      const was = last;
      last = page.key;
      // No round, nothing to ask — and the next round's first switch asks.
      if (!round.on) {
        asked = false;
        return null;
      }
      if (was === null || was === page.key || asked) return null;
      asked = true;
      return { label: page.label || "another page", system: page.kind === "page", voice: round.voice };
    },
    fresh(key) {
      asked = false;
      if (key) last = key;
    },
  };
}
