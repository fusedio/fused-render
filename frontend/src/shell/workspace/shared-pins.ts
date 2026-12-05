// THE SHARED PINS (SPEC §56 WS-58, D1592): the host document's copy of the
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
// read back without it. A strip closes a pin the list dropped on "remote",
// but on "reverted" keeps it as its own tab: the reader just pinned it.
import { dropSharedPrefsRead, getPrefsShared, onPrefsWrittenElsewhere, postPinOp, prefsSuperseded, type Prefs } from "@platform/lib/api";
import { onPrefsReread } from "@platform/lib/prefs-reread";
import { applyPinOp, cleanPins, type SharedPinOp } from "./workspace-lib";

export type PinsHow = "remote" | "reverted";

let pins: string[] | null = null;
let inflight = 0;
let failed = false;
const ears = new Set<(pins: string[], how: PinsHow) => void>();
let following = false;

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

function tell(next: string[], how: PinsHow): void {
  for (const ear of [...ears]) ear(next, how);
}

/** The list a prefs payload says, adopted when it differs (and told). */
function adopt(p: Prefs | null | undefined, how: PinsHow = "remote"): void {
  const raw = p?.pinned_tabs;
  if (!Array.isArray(raw)) return;
  const next = cleanPins(raw);
  if (pins !== null && sameList(pins, next)) return;
  pins = next;
  tell(next, how);
}

function reread(how: PinsHow): void {
  dropSharedPrefsRead();
  void getPrefsShared().then(
    (p) => {
      if (inflight === 0 && !prefsSuperseded(p)) adopt(p, how);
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

/** Hear every change of the list — another window's, a re-read's, the
 *  answer to this document's own ops — and how it came. Returns the
 *  unsubscribe. */
export function onSharedPins(ear: (pins: string[], how: PinsHow) => void): () => void {
  ears.add(ear);
  follow();
  return () => {
    ears.delete(ear);
  };
}

/** ONE CHANGE of the list: applied here at once (when the list is known;
 *  not told — the window that made it shows it already), sent as an op, and
 *  the server's answer adopted once every op of this document is answered.
 *  Resolves true when the server took it. */
export function changeSharedPins(op: SharedPinOp): Promise<boolean> {
  if (pins !== null) pins = cleanPins(applyPinOp(pins, op));
  inflight += 1;
  return postPinOp(op).then(
    (p) => {
      inflight -= 1;
      if (inflight === 0) settle(p);
      return true;
    },
    () => {
      inflight -= 1;
      failed = true;
      if (inflight === 0) settle(null);
      return false;
    },
  );
}

function settle(p: Prefs | null): void {
  if (failed) {
    failed = false;
    reread("reverted");
    return;
  }
  if (!p || prefsSuperseded(p)) reread("remote");
  else adopt(p);
}

/** Test seam: forget the list and every listener (with the prefs channel's
 *  own reset, api.ts `resetPrefsChannelForTests`, the next listener follows
 *  the channel afresh). */
export function resetSharedPinsForTests(list: string[] | null = null): void {
  following = false;
  pins = list;
  inflight = 0;
  failed = false;
  ears.clear();
}
