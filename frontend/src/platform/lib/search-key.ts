// THE IN-APP SEARCH'S SHORTCUT (SPEC §57; owner, 2026-12-02): ⌘K by default (Ctrl+K off a Mac), an in-app key —
// not an OS-global hotkey like the native launcher's ⌥Space — stored as `search_hotkey` (shell/prefs.py) and
// re-recorded in Settings › Keyboard › "Open search".
//
// The spec is the launcher's `hotkey.py` syntax (`cmd+k`, `ctrl+shift+f`): modifiers, then a key named as
// `KeyboardEvent.code` with `Key`/`Digit` dropped. `cmd` is the platform's primary modifier: ⌘ on a Mac, Ctrl off
// it (there is no ⌘ there, and the Windows key belongs to the OS) — `platform.ts isMod`'s rule.
//
// One cache per document that matches keys (a workspace host, or a plain shell window): read once through the
// shared prefs GET, then kept current by the prefs channel (a write in any tab or window) and the focus re-read.
// A workspace's frames never read it: they hand the chord to the host, which matches it (workspace-bridge
// `installWorkspaceSearchKey`).
import { useEffect, useState } from "react";
import { dropSharedPrefsRead, getPrefsShared, onPrefsWrittenElsewhere, type Prefs } from "@platform/lib/api";
import { isMac } from "@platform/lib/platform";
import { onPrefsReread } from "@platform/lib/prefs-reread";
import { isOverlayOpen } from "@platform/lib/ui-overlay";

export const DEFAULT_SEARCH_HOTKEY = "cmd+k";

/** A key press as plain data: what a frame hands its host. */
export interface SearchChord {
  code: string;
  key: string;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
}

export function chordOf(e: { code: string; key: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean }): SearchChord {
  return { code: e.code, key: e.key, ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey };
}

const ALIASES: Record<string, string> = { grave: "backquote", return: "enter" };

/** `KeyboardEvent.code` (or a spec's key) as the spec spells keys: `KeyK` → `k`, `Digit1` → `1`, else lower-case. */
export function keyName(code: string): string {
  let k = String(code || "").trim().toLowerCase();
  if (k.startsWith("key") && k.length === 4) k = k.slice(3);
  else if (k.startsWith("digit") && k.length === 6) k = k.slice(5);
  return ALIASES[k] ?? k;
}

/** THE KEYS A SHORTCUT MAY END IN: the server's own set (`fused_render/hotkey.py KEYCODES`, the names its
 *  canonicaliser accepts), copied here so the Settings recorder refuses what a save would refuse — a numpad digit,
 *  a media key — instead of leaving the old shortcut on with no word (tests/test_launcher.py checks the two lists
 *  agree). `grave` and `return` are the server's aliases of `backquote` and `enter`. */
export const SEARCH_KEY_NAMES: readonly string[] = [
  "a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n", "o", "p", "q", "r", "s", "t", "u", "v",
  "w", "x", "y", "z", "0", "1", "2", "3", "4", "5", "6", "7", "8", "9",
  "equal", "minus", "bracketright", "bracketleft", "quote", "semicolon", "backslash", "comma", "slash", "period",
  "backquote", "grave", "intlbackslash", "enter", "return", "tab", "space", "backspace", "delete", "escape",
  "home", "end", "pageup", "pagedown", "arrowleft", "arrowright", "arrowdown", "arrowup",
  "f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12", "f13", "f14", "f15", "f16", "f17",
  "f18", "f19", "f20",
];
const KEY_SET = new Set(SEARCH_KEY_NAMES);

const MODS = ["ctrl", "alt", "shift", "cmd"] as const;
type Mod = (typeof MODS)[number];

/** `spec` split into its modifiers and key; null when it is not a usable in-app shortcut — no key, a key the
 *  server does not accept (`SEARCH_KEY_NAMES`), an unknown modifier, or no modifier but ⇧ (a capital letter is
 *  typing, not a shortcut). */
export function parseSearchSpec(spec: string): { mods: Set<Mod>; key: string } | null {
  const parts = String(spec || "").toLowerCase().split("+").map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  const key = keyName(parts[parts.length - 1]);
  if (!KEY_SET.has(key)) return null;
  const mods = new Set<Mod>();
  for (const raw of parts.slice(0, -1)) {
    const m = raw === "command" || raw === "meta" ? "cmd" : raw === "option" || raw === "opt" ? "alt" : raw === "control" ? "ctrl" : raw;
    if (!(MODS as readonly string[]).includes(m)) return null;
    mods.add(m as Mod);
  }
  if (!mods.has("cmd") && !mods.has("ctrl") && !mods.has("alt")) return null;
  return { mods, key };
}

/** Is `chord` the shortcut `spec` names, on this platform? Exactly its modifiers (`cmd` is Ctrl off a Mac, and
 *  the other primary key must be up — `isMod`'s exclusivity), and its key by physical position or, for a
 *  single-character key, by the character typed (so ⌘K is ⌘K on a non-QWERTY layout too). */
export function chordMatches(chord: SearchChord, spec: string, mac: boolean = isMac): boolean {
  const p = parseSearchSpec(spec);
  if (!p) return false;
  const want = new Set<string>(mac ? p.mods : [...p.mods].map((m) => (m === "cmd" ? "ctrl" : m)));
  const held: Record<string, boolean> = { ctrl: chord.ctrl, alt: chord.alt, shift: chord.shift, cmd: chord.meta };
  if (!Object.keys(held).every((m) => held[m] === want.has(m))) return false;
  if (keyName(chord.code) === p.key) return true;
  return p.key.length === 1 && (chord.key || "").toLowerCase() === p.key;
}

const KEY_LABELS: Record<string, string> = {
  space: "Space", enter: "↩", tab: "⇥", backspace: "⌫", delete: "⌦", escape: "esc", arrowleft: "←",
  arrowright: "→", arrowup: "↑", arrowdown: "↓", equal: "=", minus: "-", bracketright: "]", bracketleft: "[",
  quote: "'", semicolon: ";", backslash: "\\", comma: ",", slash: "/", period: ".", backquote: "`",
};
const SYMBOLS: Record<Mod, string> = { ctrl: "⌃", alt: "⌥", shift: "⇧", cmd: "⌘" };
const WORDS: Record<Mod, string> = { ctrl: "Ctrl", alt: "Alt", shift: "Shift", cmd: "Ctrl" };

/** The shortcut's keys, one glyph or word each, in the platform's order: `["⇧", "⌘", "F"]` on a Mac (macOS menu
 *  order ⌃⌥⇧⌘), `["Ctrl", "Shift", "F"]` off it — what the cheat sheet draws as key pills. An unusable spec is
 *  itself, as one part. */
export function searchChordParts(spec: string, mac: boolean = isMac): string[] {
  const p = parseSearchSpec(spec);
  if (!p) return [spec];
  const key = KEY_LABELS[p.key] ?? p.key.toUpperCase();
  if (mac) return [...MODS.filter((m) => p.mods.has(m)).map((m) => SYMBOLS[m]), key];
  const words: string[] = [];
  for (const m of ["cmd", "ctrl", "alt", "shift"] as const) {
    const w = WORDS[m];
    if (p.mods.has(m) && !words.includes(w)) words.push(w);
  }
  return [...words, key];
}

/** The shortcut as the platform spells chords: `⌘K` / `⇧⌘F` on a Mac, `Ctrl+K` / `Ctrl+Shift+F` off it. An
 *  unusable spec reads as itself. */
export function searchChordLabel(spec: string, mac: boolean = isMac): string {
  return searchChordParts(spec, mac).join(mac ? "" : "+");
}

/** The spec a recorder makes of a key press, or null while only modifiers are down or none but ⇧ is held. Off a
 *  Mac, Ctrl is recorded as `cmd` (the platform's primary key), so the stored spec reads the same everywhere. */
export function specFromEvent(e: { code: string; key: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean }, mac: boolean = isMac): string | null {
  if (["Shift", "Control", "Alt", "Meta", "CapsLock", "Fn"].includes(e.key)) return null;
  const mods: string[] = [];
  if (e.ctrlKey && mac) mods.push("ctrl");
  if (e.altKey) mods.push("alt");
  if (e.shiftKey) mods.push("shift");
  if (mac ? e.metaKey : e.ctrlKey) mods.push("cmd");
  const spec = mods.concat([keyName(e.code)]).join("+");
  return parseSearchSpec(spec) ? spec : null;
}

/** Why a press makes no shortcut, for the recorder's hint: `key` — the server would refuse that key (a numpad digit,
 *  a media key); `modifier` — no ⌘ / Ctrl, ⌃ or ⌥ held. Null for a modifier pressed alone (still waiting) or a
 *  press that does make one. */
export function searchKeyRefusal(e: { code: string; key: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean }, mac: boolean = isMac): "key" | "modifier" | null {
  if (["Shift", "Control", "Alt", "Meta", "CapsLock", "Fn"].includes(e.key)) return null;
  if (!KEY_SET.has(keyName(e.code))) return "key";
  return specFromEvent(e, mac) ? null : "modifier";
}

// ---- the cache ------------------------------------------------------------------------------------------------

let spec = DEFAULT_SEARCH_HOTKEY;
let generation = 0;
// Reads overlapping: only the one started last may land (an older GET answering late would put an older key back).
let readSeq = 0;
let following = false;
const listeners = new Set<(s: string) => void>();

function set(next: string | undefined) {
  const v = next && parseSearchSpec(next) ? next : DEFAULT_SEARCH_HOTKEY;
  if (v === spec) return;
  spec = v;
  for (const l of listeners) l(v);
}

/** Land a prefs read (the first, a focus re-read): only if it is the latest started and no write came meanwhile.
 *  Exported for its test. */
export function applySearchHotkeyRead(read: Promise<Prefs>): void {
  apply(read);
}

function apply(read: Promise<Prefs>) {
  const departed = generation;
  const mine = ++readSeq;
  read.then(
    (p) => {
      if (generation === departed && mine === readSeq) set(p.search?.hotkey);
    },
    () => undefined, // a failed read is not an answer
  );
}

/** A workspace frame took the focus (`installWorkspaceSearchKey`): the window came back to the app through one of
 *  its tabs, where the host's own `focus` never fires — re-read, at most every few seconds. */
export const SEARCH_REREAD_EVENT = "fused:search-key-reread";
const REREAD_MIN_MS = 5000;
let lastReread = 0;
function rereadNow() {
  const now = Date.now();
  if (now - lastReread < REREAD_MIN_MS) return;
  lastReread = now;
  dropSharedPrefsRead();
  apply(getPrefsShared());
}

/** Start following the stored shortcut (idempotent). */
export function followSearchHotkey(): void {
  if (following) return;
  following = true;
  apply(getPrefsShared());
  onPrefsReread(apply);
  if (typeof window !== "undefined") window.addEventListener(SEARCH_REREAD_EVENT, rereadNow);
  onPrefsWrittenElsewhere((p) => {
    generation += 1;
    set(p.search?.hotkey);
  });
}

/** The stored shortcut, as last heard (the default until the first read lands). */
export function searchHotkey(): string {
  return spec;
}

/** A known-fresh answer (the Settings row's PUT reply). */
export function publishSearchHotkey(next: string | undefined): void {
  generation += 1;
  set(next);
}

/** The shortcut's label, kept current. */
export function useSearchKeyLabel(): string {
  const [s, setS] = useState(spec);
  useEffect(() => {
    followSearchHotkey();
    listeners.add(setS);
    setS(spec);
    return () => {
      listeners.delete(setS);
    };
  }, []);
  return searchChordLabel(s);
}

const MODAL_SELECTOR = "[aria-modal='true']:not(.inapp-search), dialog[open]";

/** Is this modal ON SCREEN? Pages keep hidden ones in the DOM for good (the markdown template's `#lightbox`,
 *  `hidden`; an app's zero-size `.modal`), and those must not block the search: not `[hidden]` itself or under a
 *  hidden ancestor, a rendered box (`display: none` anywhere above leaves none) with a size, and not
 *  `visibility: hidden`. */
export function modalShowing(el: Element): boolean {
  try {
    if (el.closest("[hidden]")) return false;
    if (el.getClientRects().length === 0) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const view = el.ownerDocument?.defaultView;
    if (view && view.getComputedStyle(el).visibility === "hidden") return false;
    return true;
  } catch {
    return false;
  }
}

/** Is a modal dialog (other than the search itself) showing in `doc`? `except`: a selector for a surface that
 *  does not count (the + menu, which the search's key closes). */
export function modalUpIn(doc: Document, except?: string): boolean {
  try {
    return Array.from(doc.querySelectorAll(MODAL_SELECTOR)).some(
      (el) => modalShowing(el) && !(except && (el.closest(except) || el.querySelector(except))),
    );
  } catch {
    return false;
  }
}

/** Is something in `doc` that the search must not open over: a modal dialog on screen (other than the search
 *  itself), or an overlay holding this document's lock (a context menu, a preview)? */
export function searchBlockedIn(doc: Document): boolean {
  if (modalUpIn(doc)) return true;
  return doc === document && isOverlayOpen();
}

/** THE KEY, in this document: a capture-phase keydown (a page's own handling cannot swallow it) that hands every
 *  modified press to `ask` with whether this document has something up the search must not cover, and the
 *  element that has the keyboard where it was pressed (a close hands it back there). `ask` answers whether it took
 *  the press. Returns the uninstall.
 *
 *  AND IN EVERY SAME-ORIGIN FRAME NESTED IN IT (an app's `/render` page, a template's page, an embedded explorer
 *  pane, a canvas — at any depth): those documents run no shell of their own that listens, so the keyboard inside
 *  an app's page would never reach the search. Their document hears the press in the BUBBLE phase and only when
 *  nothing in the page took it (`defaultPrevented`): a page with its own use for the chord wins — the markdown
 *  editor's ⌘K = Insert link with the caret in it, an app's own ⌘K. Each frame is attached on every load (a capture
 *  listener for `load` on the document hears every nested frame's), so a navigation or reload is followed. A frame
 *  the host marks (`data-ws-role`: a tab, the panel) listens for itself. A cross-origin frame cannot be reached. */
export function installSearchKey(
  ask: (chord: SearchChord, blocked: boolean, from: Element | null) => boolean,
): () => void {
  if (typeof document === "undefined") return () => undefined;
  let live = true;
  const onKey = (e: KeyboardEvent) => {
    if (e.isComposing || e.repeat || !(e.metaKey || e.ctrlKey || e.altKey)) return;
    if (!ask(chordOf(e), searchBlockedIn(document), document.activeElement)) return;
    e.preventDefault();
    e.stopPropagation();
  };
  document.addEventListener("keydown", onKey, true);
  const seen = new WeakSet<Document>();
  const watch = (doc: Document, blocked: () => boolean) => {
    const attach = (frame: Element) => {
      if (frame.tagName !== "IFRAME" || frame.hasAttribute("data-ws-role")) return;
      let inner: Document | null = null;
      try {
        inner = (frame as HTMLIFrameElement).contentDocument;
      } catch {
        return; // cross-origin
      }
      if (!inner || seen.has(inner)) return;
      seen.add(inner);
      const doc2 = inner;
      const blockedHere = () => modalUpIn(doc2) || blocked();
      // On the DOCUMENT, bubble phase: a fresh document per navigation, so one listener each, after the page's own.
      doc2.addEventListener("keydown", (e: KeyboardEvent) => {
        if (!live || e.defaultPrevented || e.isComposing || e.repeat || !(e.metaKey || e.ctrlKey || e.altKey)) return;
        // `from`: what has the keyboard in this page NOW, before the search takes it — where a close gives it back.
        if (ask(chordOf(e), blockedHere(), doc2.activeElement)) e.preventDefault();
      });
      watch(doc2, blockedHere);
    };
    doc.addEventListener(
      "load",
      (e) => {
        if (live && e.target && (e.target as Element).tagName === "IFRAME") attach(e.target as Element);
      },
      true,
    );
    for (const f of Array.from(doc.querySelectorAll("iframe"))) attach(f);
  };
  watch(document, () => searchBlockedIn(document));
  return () => {
    live = false;
    document.removeEventListener("keydown", onKey, true);
  };
}

/** Tests only. */
export function resetSearchKeyForTests(): void {
  spec = DEFAULT_SEARCH_HOTKEY;
  generation = 0;
  readSeq = 0;
  following = false;
  listeners.clear();
}
