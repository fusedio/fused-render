// THE SHARED PINS (SPEC §56 WS-58, D1593): the host document's copy of the
// `pinned_tabs` pref — ONE pin list for every window (owner, 2026-12-05).
// Every window's strip is Home, then these in their order, then its own tabs
// (WorkspaceHost reconciles its strip to them, workspace-lib `reconcilePins`).
//
// READ BEFORE THE FIRST RENDER (main.tsx hands `hydrateSharedPins` to the
// boot's bounded UI-state wait, for a host only), so a window's strip paints
// with the pins from its first frame instead of drawing without them and
// jumping. A read that never lands leaves the list unknown (`null`); a read
// that lands late is told like any change.
//
// CHANGED BY OPS, NEVER BY A WHOLE LIST (`changeSharedPins`, api.ts
// `postPinOp`): a window sends what it changed — add, remove, order, merge —
// and the server applies it to the stored list atomically, so two windows
// changing it at once never undo each other, and a launch whose restored
// windows each bring their own URL's pins (`merge`, add-only) keeps them all.
// The op is applied here at once (`applyPinOp`), and the server's answer —
// once every op of this document is answered — is the list. FOLLOWED ACROSS
// WINDOWS through the prefs channel (api.ts `onPrefsWrittenElsewhere`) and
// the re-read when a window comes back (prefs-reread); while an op of ours is
// out, what other windows say waits for our answer, which carries their
// change too (or, superseded, is followed by a fresh read).
//
// Every listener hears HOW the list came: "remote" — another window, a
// re-read, our own answer; "reverted" — an op of ours FAILED and the list was
// read back without it, with the pins those failed ops ADDED (`kept`). A
// strip closes a pin the list dropped, except one of `kept`, which stays as
// its own tab: the reader just pinned it. `kept` waits for the first read
// that lands (a failed re-read keeps it), and ops leave one at a time, in
// order, so a pin and its unpin never reach the server swapped.
import { dropSharedPrefsRead, getPrefsShared, onPrefsWrittenElsewhere, postPinOp, prefsSuperseded, type Prefs } from "@platform/lib/api";
import { onPrefsReread } from "@platform/lib/prefs-reread";
import { applyPinOp, cleanPins, isPinnableUrl, samePinnedPage, type SharedPinOp } from "./workspace-lib";

export type PinsHow = "remote" | "reverted";

let pins: string[] | null = null;
// The stored list's own strings: two windows pinning one page in two
// spellings at once store both, and `cleanPins` shows only the first.
let spellings: string[] = [];
let inflight = 0;
// The pins this document's failed ops added, until a read lands.
let failedAdds: string[] = [];
// The ops in flight, one after another.
let chain: Promise<unknown> = Promise.resolve();
const ears = new Set<(pins: string[], how: PinsHow, kept: readonly string[]) => void>();
let following = false;

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

function tell(next: string[], how: PinsHow, kept: readonly string[]): void {
  for (const ear of [...ears]) ear(next, how, kept);
}

// The hidden spellings last sent for removal, until it is taken (one try
// per set: a remove that keeps failing is not retried in a loop).
let pruned = "";

/** The stored spellings of a page after its first (`samePinnedPage`): hidden
 *  by `cleanPins`, yet each takes one of the server's 50 seats. */
function hiddenSpellings(stored: readonly string[]): string[] {
  return stored.filter((u, i) => stored.slice(0, i).some((v) => samePinnedPage(v, u)));
}

/** The list a prefs payload says, adopted when it differs (and told) —
 *  "reverted", with them, while failed adds wait for a read. A page stored
 *  in two spellings (two windows pinning it at once) has the later ones
 *  removed, so they never fill the list's seats unseen. */
function adopt(p: Prefs | null | undefined): void {
  const raw = p?.pinned_tabs;
  if (!Array.isArray(raw)) return;
  const next = cleanPins(raw);
  spellings = raw.filter(isPinnableUrl);
  const hidden = hiddenSpellings(spellings);
  if (hidden.length && hidden.join("\n") !== pruned) {
    const key = (pruned = hidden.join("\n"));
    // Taken: the same spelling stored again later is pruned again.
    void send({ op: "remove", urls: hidden }, false).then((ok) => {
      if (ok && pruned === key) pruned = "";
    });
  }
  const kept = failedAdds;
  failedAdds = [];
  if (pins !== null && sameList(pins, next)) return;
  pins = next;
  tell(next, kept.length ? "reverted" : "remote", kept);
}

function reread(): void {
  dropSharedPrefsRead();
  void getPrefsShared().then(
    (p) => {
      if (inflight === 0 && !prefsSuperseded(p)) adopt(p);
    },
    () => undefined,
  );
}

function follow(): void {
  if (following) return;
  following = true;
  onPrefsWrittenElsewhere((p) => {
    if (inflight === 0) adopt(p);
  });
  onPrefsReread((read) => {
    void read.then(
      (p) => {
        if (inflight === 0 && !prefsSuperseded(p)) adopt(p);
      },
      () => undefined,
    );
  });
}

/** Read the list (main.tsx, a host only, inside the boot's bounded wait).
 *  Never rejects; a read that lands after the first render is told to the
 *  host like any change. */
export function hydrateSharedPins(): Promise<void> {
  return getPrefsShared().then(
    (p) => {
      if (pins === null && inflight === 0) adopt(p);
    },
    () => undefined,
  );
}

/** The list as known now; null until it has been read. */
export function sharedPins(): string[] | null {
  return pins;
}

/** Every stored spelling of the pin on `url`'s page (`samePinnedPage`): an
 *  unpin removes them all, so a hidden second spelling never brings it back. */
export function pinSpellingsOf(url: string): string[] {
  return spellings.filter((u) => samePinnedPage(u, url));
}

/** Hear every change of the list — another window's, a re-read's, the
 *  answer to this document's own ops — and how it came. Returns the
 *  unsubscribe. */
export function onSharedPins(ear: (pins: string[], how: PinsHow, kept: readonly string[]) => void): () => void {
  ears.add(ear);
  follow();
  return () => {
    ears.delete(ear);
  };
}

/** The pages an answered op asked for that the answer lacks (`samePinnedPage`):
 *  an add or a merge the server took but could not seat (the list filled up
 *  in another window meanwhile). */
function notSeated(op: SharedPinOp, stored: readonly unknown[]): string[] {
  const asked = op.op === "add" ? [op.url] : op.op === "merge" ? op.urls : [];
  return asked.filter((u) => isPinnableUrl(u) && !stored.some((s) => typeof s === "string" && samePinnedPage(s, u)));
}

/** The spellings of an unpinned page still in the answer to its remove: one
 *  another window stored meanwhile, unheard here (the server matches exact
 *  strings). */
function leftBehind(op: SharedPinOp, stored: readonly unknown[]): string[] {
  if (op.op !== "remove") return [];
  return stored.filter((s): s is string => isPinnableUrl(s) && !op.urls.includes(s) && op.urls.some((u) => samePinnedPage(s, u)));
}

/** ONE CHANGE of the list: applied here at once (when the list is known;
 *  not told — the window that made it shows it already), sent as an op, and
 *  the server's answer adopted once every op of this document is answered.
 *  Resolves true when the server took it. An add the answer does not seat
 *  counts as refused (its pin stays the window's own tab); an unpin whose
 *  answer still holds another spelling of the page removes that too. */
export function changeSharedPins(op: SharedPinOp): Promise<boolean> {
  return send(op, true);
}

function send(op: SharedPinOp, followUp: boolean): Promise<boolean> {
  if (pins !== null) pins = cleanPins(applyPinOp(pins, op));
  spellings = applyPinOp(spellings, op);
  inflight += 1;
  const sent = chain.then(() => postPinOp(op));
  chain = sent.then(
    () => undefined,
    () => undefined,
  );
  return sent.then(
    (p) => {
      const raw: unknown = p?.pinned_tabs;
      const stored = Array.isArray(raw) ? (raw as unknown[]) : null;
      if (stored) failedAdds.push(...notSeated(op, stored));
      const rest = stored && followUp ? leftBehind(op, stored) : [];
      // Sent before this one counts as answered, so the list is adopted
      // only once the follow-up is answered too.
      if (rest.length) void send({ op: "remove", urls: rest }, false);
      inflight -= 1;
      if (inflight === 0) settle(p);
      return true;
    },
    () => {
      inflight -= 1;
      if (op.op === "add") failedAdds.push(op.url);
      else if (op.op === "merge") failedAdds.push(...op.urls);
      if (inflight === 0) settle(null);
      return false;
    },
  );
}

function settle(p: Prefs | null): void {
  if (!p || failedAdds.length || prefsSuperseded(p)) reread();
  else adopt(p);
}

/** Test seam: forget the list and every listener (with the prefs channel's
 *  own reset, api.ts `resetPrefsChannelForTests`, the next listener follows
 *  the channel afresh). */
export function resetSharedPinsForTests(list: string[] | null = null): void {
  following = false;
  pins = list;
  spellings = list ?? [];
  inflight = 0;
  failedAdds = [];
  pruned = "";
  chain = Promise.resolve();
  ears.clear();
}
