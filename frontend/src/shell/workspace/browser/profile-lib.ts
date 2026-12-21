// The browser profiles' UI, its pure half (D1741, SPEC BT-15): what a typed
// name is refused for and what a delete says it does. DOM-free, for its test.
import type { BrowserProfile } from "@platform/lib/browser-profiles";

/** Names longer than this are cut (the server cuts them too). */
export const PROFILE_NAME_MAX = 40;

export const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;

/** What a name the reader typed is refused for, before the server is asked,
 *  in the server's own sentences (`browser_profiles.clean_name`). Null: fine. */
export function nameProblem(name: string, others: readonly { name: string }[]): string | null {
  const v = name.trim();
  if (!v) return "Enter a name.";
  if (/[/\\:]/.test(v)) return "A name cannot contain / or :.";
  if (v.startsWith(".")) return "A name cannot start with a dot.";
  const low = v.toLocaleLowerCase();
  if (others.some((o) => o.name.toLocaleLowerCase() === low)) return "Name already used.";
  return null;
}

/** What deleting `p` does, in plain words (the confirm's text). */
export function deleteText(p: BrowserProfile, tabs: number): string {
  const parts = [`Signs out of everything in ${p.name}.`];
  if (tabs > 0) parts.push(`Closes ${plural(tabs, "tab")}.`);
  parts.push(p.site_count > 0 ? `Its folder and ${plural(p.site_count, "site")} go to Trash, with their history.` : "Its folder goes to Trash.");
  if (typeof p.chat_count === "number" && p.chat_count > 0) parts.push(`${plural(p.chat_count, "chat")} ${p.chat_count === 1 ? "is" : "are"} archived.`);
  return parts.join(" ");
}
