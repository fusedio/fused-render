// "Is this folder row an app?" for its right-click menu (Listing's openRowMenu).
// Only the server knows (GET /api/apps/entry, the one entry rule), so the
// answer is a request — asked once per path and kept (`entryCache`), started
// as early as the press (the right button's pointerdown lands before the
// contextmenu event), and given `waitMs` before the menu opens without it.
//
// A late answer is not dropped: an app folder whose answer missed the window
// used to get the plain folder's menu for good (no Share…, Download app or App
// settings). `awaitRowEntry` opens the plain menu at the deadline and then
// shows the app's in place when the answer lands — the only change a reader
// can see is rows joining a menu a wedged mount kept waiting.

export interface EntryCache {
  // The folder's entry page (null: not an app, or unreadable). One request
  // per path; a failed one is forgotten so the next right-click asks again.
  get(path: string): Promise<string | null>;
  clear(): void;
}

export function makeEntryCache(fetchEntry: (path: string) => Promise<string | null>): EntryCache {
  const answers = new Map<string, Promise<string | null>>();
  return {
    get(path) {
      const known = answers.get(path);
      if (known) return known;
      const asked: Promise<string | null> = fetchEntry(path).catch(() => {
        if (answers.get(path) === asked) answers.delete(path);
        return null;
      });
      answers.set(path, asked);
      return asked;
    },
    clear() {
      answers.clear();
    },
  };
}

// `show(entry, late)`: once with the answer in time (or null at the deadline),
// and once more (`late`) when an app's answer arrives after the deadline.
// `alive()` is the caller's cancel token — a newer menu, Escape, a scroll or a
// navigation — checked before every show. Returns a cancel for the timer.
export function awaitRowEntry(
  answer: Promise<string | null>,
  waitMs: number,
  alive: () => boolean,
  show: (entry: string | null, late: boolean) => void,
): () => void {
  let shown = false;
  const timer = setTimeout(() => {
    if (shown || !alive()) return;
    shown = true;
    show(null, false);
  }, waitMs);
  void answer.then((entry) => {
    clearTimeout(timer);
    if (!alive()) return;
    if (!shown) {
      shown = true;
      show(entry, false);
    } else if (entry) {
      show(entry, true);
    }
  });
  return () => clearTimeout(timer);
}
