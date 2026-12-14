// THE NOUN EACH TARGET LAST STATTED TO (owner, 2026-12-14: "header of sidebar
// … flashes"). A chat-only mount — the workspace panel's home, mounted anew
// each time it follows the tab — starts on it (`usePaneState`), so its head's
// place tags and its placeholder are there at the first paint instead of one
// stat round trip later (a head of a lone ⋮, then the tags). The mount's own
// stat still runs and its answer stands.
//
// Its own module, apart from AppPane: the shell's host primes it (the chat
// itself is a lazy chunk; this pulls in no pane chrome).
import { statPath } from "@platform/lib/api";
import { runAppEntry } from "../protocol/agent";
import { decidePane, type PaneNoun, type TargetNoun } from "./paneUrl";

type Nouns = { noun: TargetNoun; paneNoun: PaneNoun };

const known = new Map<string, Nouns>();
/** The asks `primePaneNoun` has out, one per target. */
const asks = new Map<string, Promise<void>>();
/** How often each target was forgotten: an ask that began before a forget
 *  must not remember what it then hears. */
const forgets = new Map<string, number>();

/** What `file` last statted to, if it has. */
export function knownNoun(file: string): Nouns | undefined {
  return known.get(file);
}

/** A stat's answer for `file` (a mount's, or a prime's). */
export function rememberNoun(file: string, nouns: Nouns): void {
  known.set(file, { noun: nouns.noun, paneNoun: nouns.paneNoun });
}

/** Forget what `file` statted to: its stat just failed (deleted, moved), so
 *  the next mount must not start on a noun the target no longer has. */
export function forgetNoun(file: string): void {
  known.delete(file);
  // An ask still out for it started before this failure: its answer is stale.
  forgets.set(file, (forgets.get(file) ?? 0) + 1);
}

/** Stat a chat-only target ahead of its mount, so even its FIRST mount starts
 *  on its noun (the workspace panel asks this for each open tab's home while
 *  it shows a home, before a switch can bring one). Once per target; a failed
 *  ask leaves nothing, and the mount's own stat answers as before. */
export function primePaneNoun(file: string): Promise<void> {
  if (!file || known.has(file)) return Promise.resolve();
  let ask = asks.get(file);
  if (!ask) {
    const began = forgets.get(file) ?? 0;
    ask = (async () => {
      const stat = await statPath(file);
      const appEntry = stat.is_dir ? await runAppEntry(file).catch(() => null) : null;
      const decision = decidePane({ file, chatOnly: true, stat, appEntry });
      // A mount's own answer that landed first stands.
      if (!known.has(file) && (forgets.get(file) ?? 0) === began) rememberNoun(file, decision);
    })()
      .catch(() => {})
      .finally(() => asks.delete(file));
    asks.set(file, ask);
  }
  return ask;
}

/** Tests only: forget every remembered noun and every ask out. */
export function resetKnownNounsForTests(): void {
  known.clear();
  asks.clear();
  forgets.clear();
}
