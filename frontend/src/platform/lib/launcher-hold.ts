// A NAMED HOLD ON THE MAC LAUNCHER'S SYSTEM-WIDE SHORTCUTS (POST /api/launcher/suspend with a `holder`;
// launcher.py `suspend_hold`): the in-app search while it is up and the search-shortcut recorder while it records
// (SPEC §57). The server binds them again only when the last hold goes and drops a named hold not re-asserted
// within its expiry, so the hold is re-asserted on a timer while it stands.
//
// ONE REQUEST AT A TIME, IN ORDER: each re-assert waits for the one before, and the give-back waits for the last
// one sent. A re-assert still on its way when the hold is let go would otherwise land after the give-back and take
// the hold again until it expired.
import { postLauncherSuspend } from "@platform/lib/api";

export const LAUNCHER_HOLD_KEEP_MS = 15_000; // well inside launcher.py SUSPEND_TTL_S (45 s)

type Post = (on: boolean, holder: string) => Promise<unknown>;
type Every = (fn: () => void, ms: number) => () => void;

const everyMs: Every = (fn, ms) => {
  const t = window.setInterval(fn, ms);
  return () => window.clearInterval(t);
};

/** Take a hold now, re-assert it every `keepMs`, and return its release (the give-back, after every request sent
 *  before it has settled). `post` / `every` are seams for the test. */
export function holdLauncherShortcuts(
  holder: string,
  opts: { keepMs?: number; post?: Post; every?: Every } = {},
): () => void {
  const post = opts.post ?? ((on, h) => postLauncherSuspend(on, h));
  const every = opts.every ?? everyMs;
  let released = false;
  let last: Promise<unknown> = post(true, holder).catch(() => undefined);
  const stop = every(() => {
    last = last.then(() => (released ? undefined : post(true, holder))).catch(() => undefined);
  }, opts.keepMs ?? LAUNCHER_HOLD_KEEP_MS);
  return () => {
    if (released) return;
    released = true;
    stop();
    void last.then(() => post(false, holder)).catch(() => undefined);
  };
}

/** A fresh holder id: `kind` says whose (the search, the recorder) in the server's log. */
export function launcherHolderId(kind: string): string {
  return kind + "-" + Math.random().toString(36).slice(2) + Date.now().toString(36);
}
