// QUICK ACTIONS on the panel's home when the page on the left is a web tab
// (D1745; the owner's assisted-browsing notes, "Panel home on a web tab":
// "quick actions … Always shown"). One tap starts a chat on this tab with a
// ready prompt. Only actions the browser tools can do today (read the page),
// none that needs words from the person.

export interface QuickAction {
  label: string;
  prompt: string;
}

export const WEB_QUICK_ACTIONS: readonly QuickAction[] = [
  {
    label: "Summarise this page",
    prompt: "Read the page in my browser tab and summarise it in a few short points.",
  },
  {
    label: "What can I do on this page?",
    prompt: "Read the page in my browser tab and tell me briefly what it is for and what I can do on it.",
  },
  {
    label: "List the main links",
    prompt: "Read the page in my browser tab and list its main links, one line each on where it goes.",
  },
];

/** The quick actions the panel home shows: on a web tab with a page (`site`)
 *  in a Claude chat (the one that has the browser tools); none otherwise. */
export function quickActionsFor(site: string | null | undefined, backend: string): readonly QuickAction[] {
  return site && backend === "claude" ? WEB_QUICK_ACTIONS : [];
}
