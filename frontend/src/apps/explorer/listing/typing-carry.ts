// TYPING CARRIED ACROSS A HAND-OFF (D1618).
//
// A box that hands its query to another page — a new tab's bar to the home
// folder (shell/workspace/NewTabBar), a file's box to its parent folder
// (FileSearchField): `navigate(…, { q })` — is replaced by that page's own
// field. Between the two there is NO FIELD: the old one is on its way out
// (what is typed into it goes with it), and the new one waits on the folder's
// stat and its own first paint. Letters typed in that gap were lost — a reader
// typing "roadmap" at speed arrived at "rodmap", and one who stopped typing
// arrived with the caret nowhere (UI check, 2026-12-11).
//
// So the hand-off starts a CARRY, holding the text handed over (`base`).
// From then on the letters typed (and Backspace) are KEPT, in order, and a
// search field that takes the keyboard as it stands (SearchField) shows the
// base with them after it.
//
// THE CARRY OUTLIVES THE FIRST FIELD: the folder's page draws its field, then
// draws it again once its listing has loaded, and the second one reads the
// address again — which still says the text handed over, the typed-on text
// reaching it only after a pause. So "reports" typed at speed arrived as
// "reorts": the letters typed into the first field went with it (UI check,
// 2026-12-12). Every field that stands while the carry does is given the
// base and ALL the keys since, so the second holds what the first did.
// It ends when the box that started one is drawn anew (a Back to the new tab
// page: `endTypingCarry`), on a press of the pointer (the reader moved on), on Escape, on any
// other editing key, a paste, a cut, a drop or an IME's start (the text is no
// longer base-plus-keys), or after a few seconds.
//
// NOTHING IS SWALLOWED FROM A FIELD: a key that still has a text field under
// it (the old box, until it is gone — or for good, where the hop was refused)
// is delivered as always, and kept as well. Only a key with no field under it
// is held back from the page, which would act on it (Space scrolls; a letter
// starts the listing's own type-to-search half-way through the word).

/** What a carry keeps: one typed character, or "Backspace". */
export type CarriedKey = string;

/** The key a carry keeps for this press, or null (a chord, a named key, a
 *  composition in progress: not text typed into a field as it stands). */
export function carriedKey(e: {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
}): CarriedKey | null {
  if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return null;
  if (e.key === "Backspace") return "Backspace";
  // One character: a letter, a digit, a space, punctuation. Named keys
  // ("Enter", "ArrowDown", "Dead", "Process") are longer.
  return [...e.key].length === 1 ? e.key : null;
}

/** `text` after `keys`, in order: a character is appended, Backspace takes
 *  the last one off (off an empty text, nothing). */
export function applyCarriedKeys(text: string, keys: readonly CarriedKey[]): string {
  let out = text;
  for (const k of keys) {
    if (k === "Backspace") out = [...out].slice(0, -1).join("");
    else out += k;
  }
  return out;
}

/** How long a carry waits for a field before it gives up. The gap it covers
 *  is a folder's stat and a first paint; past this the hop landed on no
 *  field: the keys held so far are dropped (there is no field to give them
 *  to), and the keys typed from then on reach the page as always. */
export const CARRY_MS = 3000;

/** Edits that are not keys kept: each ends the carry (header). */
const OTHER_EDITS = ["paste", "cut", "drop", "compositionstart"] as const;

interface Carry {
  from: unknown;
  /** The text handed over. */
  base: string;
  keys: CarriedKey[];
  stop: () => void;
}
let carry: Carry | null = null;

function isTextField(target: unknown): boolean {
  const el = target as { tagName?: unknown; isContentEditable?: unknown } | null;
  if (!el || typeof el.tagName !== "string") return false;
  return el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable === true;
}

function endCarry(): void {
  const c = carry;
  carry = null;
  c?.stop();
}

/** A box hands its query off (`from`: its own input, which is not the field
 *  the carry is for). Call it right before the `navigate`. */
export function carryTyping(from: unknown, base = ""): void {
  endCarry();
  if (typeof document === "undefined" || typeof window === "undefined") return;
  const keys: CarriedKey[] = [];
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      endCarry();
      return;
    }
    // A modifier alone changes nothing.
    if (e.key === "Shift" || e.key === "Control" || e.key === "Alt" || e.key === "Meta" || e.key === "CapsLock") return;
    const key = carriedKey(e);
    if (key === null) {
      // An arrow, Delete, Enter, Tab, a chord: the text or the caret is no
      // longer what the keys kept say (header).
      endCarry();
      return;
    }
    keys.push(key);
    if (isTextField(e.target)) return; // delivered as always (header)
    e.preventDefault();
    e.stopPropagation();
  };
  const onPointer = () => endCarry();
  // The document and the window it was armed on, kept: the stop must reach
  // the same two even if the globals have changed since (a test's stubs).
  const doc = document;
  const win = window;
  doc.addEventListener("keydown", onKey, true);
  doc.addEventListener("pointerdown", onPointer, true);
  for (const type of OTHER_EDITS) doc.addEventListener(type, onPointer, true);
  const timer = win.setTimeout(endCarry, CARRY_MS);
  carry = {
    from,
    base,
    keys,
    stop: () => {
      doc.removeEventListener("keydown", onKey, true);
      doc.removeEventListener("pointerdown", onPointer, true);
      for (const type of OTHER_EDITS) doc.removeEventListener(type, onPointer, true);
      win.clearTimeout(timer);
    },
  };
}

/** Is a hand-off in flight that `field` (an input) did not start? The field
 *  it is for takes the keyboard on a yes. */
export function carryingTyping(field: unknown): boolean {
  return carry !== null && (carry.from === null || carry.from !== field);
}

/** `field` has the keyboard while a hand-off it did not start is in flight:
 *  the text it holds now — the text handed over and every key since. Null
 *  where there is no such hand-off. The carry goes on (header). */
export function carriedText(field: unknown): string | null {
  if (!carryingTyping(field)) return null;
  return applyCarriedKeys(carry!.base, carry!.keys);
}

/** The page a hand-off left is on screen again (a Back to the new tab page
 *  inside the carry's few seconds): its box is a new, empty one, not the
 *  field the carry was for. */
export function endTypingCarry(): void {
  endCarry();
}

/** Tests: no carry left standing between cases. */
export function resetTypingCarry(): void {
  endCarry();
}
