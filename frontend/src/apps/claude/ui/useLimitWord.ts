// THE CHAT HEADER'S "paused · resumes 4:00 AM", read off THIS conversation's own
// `/api/tasks` row (Bugbot PR #1124).
//
// WHY IT IS NOT `sched.rec`. That row is the scheduled-message block's, and the
// block only fetches it while a CARD is drawn — "is anything of this
// conversation's waiting" (`useSchedule`'s `hasCard`). A session that hit the
// plan's usage limit with nothing pending behind it therefore had no row at all,
// and the one surface the reader is actually looking at said nothing about the
// one thing that had stopped their chat.
//
// SO IT IS ITS OWN READ, and a cheap one: the listing on mount, again on
// `tasks-changed` (which is exactly what the comeback's own POST announces —
// protocol/run-controller `scheduleComeback`), and never twice inside
// `LIMIT_REFRESH_MS`. A limit is an event, and the two things that can produce
// one both ring the announcement; so does a chat taking its warnings down
// (D1715, run-controller `emit`). And WHILE the word is up it is re-read every
// `LIMIT_RECHECK_MS`, so a chat that resumed somewhere that rang nothing here
// does not stay "paused" in red.
//
// THE LISTING IS THE DOCUMENT'S HELD ONE (shell/tasksPulse `readListingOnce`),
// not a download of this hook's own: on mount the rows as held when they have
// this chat's row (a read that starts now when they do not), and after the
// announcement a read that starts now, since that is news the held rows may
// not have heard yet.
import { useEffect, useState } from "react";
import { readListingOnce } from "@shell/tasksPulse";
import { TASKS_CHANGED_EVENT } from "@platform/lib/tasksChanged";
import { usageLimitStatusWord, type UsageLimitFacts } from "@platform/lib/usage-limit";

/** The floor between two reads, `useSchedule`'s `REC_REFRESH_MS` restated for
 *  the same reason it exists: the announcement can be rung several times in one
 *  second (a turn starting, a comeback landing) and the listing is a glob over
 *  every transcript on the machine. */
export const LIMIT_REFRESH_MS = 5000;

/** While the paused word is showing, how often it is read again (D1715). */
export const LIMIT_RECHECK_MS = 30_000;

/** Injectable for the suite's sake, so a test proving the floor does not sleep
 *  five real seconds per assertion. */
export interface LimitWordDeps {
  getTasks?: (opts: {
    fresh: boolean;
    needs: (rows: UsageLimitFactsRow[]) => boolean;
  }) => Promise<{ tasks?: UsageLimitFactsRow[] }>;
  now?: () => number;
  floorMs?: number;
  /** `LIMIT_RECHECK_MS`, for the suite. */
  recheckMs?: number;
}

/** Only what this reads — `key` to find the row, and the three fields the
 *  sentence is built from. */
export type UsageLimitFactsRow = UsageLimitFacts & { key?: string };

/**
 * "paused · resumes 4:00 AM" for the chat keyed `taskKey`, "" for every other
 * conversation and for one whose row cannot be read.
 *
 * `taskKey` is the session id, or `pending:<leader entry>` for a chat that has
 * not run yet — the same key `useTaskId` compares, so one read answers for both
 * kinds of conversation.
 */
export function useLimitWord(taskKey: string, deps: LimitWordDeps = {}): string {
  const [word, setWord] = useState("");
  const fetchTasks = deps.getTasks;
  const clock = deps.now;
  const floor = deps.floorMs;
  const recheck = deps.recheckMs;
  useEffect(() => {
    if (!taskKey) {
      setWord("");
      return;
    }
    let live = true;
    let busy = false;
    let last = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    /** The word as last read: the recheck runs only while it says something. */
    let shown = "";
    const now = clock ?? Date.now;
    const gap = floor ?? LIMIT_REFRESH_MS;
    const api =
      fetchTasks ??
      ((opts: { fresh: boolean; needs: (rows: UsageLimitFactsRow[]) => boolean }) =>
        readListingOnce(opts).then((tasks) => ({ tasks: tasks as UsageLimitFactsRow[] })));
    const hasRow = (rows: UsageLimitFactsRow[]) => rows.some((t) => t && t.key === taskKey);
    const read = (fresh: boolean) => {
      // NEVER TWO AT ONCE: the announcement is rung by several things and a
      // second listing started over the first buys nothing but load.
      if (busy) return;
      busy = true;
      last = now();
      void api({ fresh, needs: hasRow })
        .then((data) => {
          if (!live) return;
          const row = (data.tasks || []).find((t) => t && t.key === taskKey);
          shown = usageLimitStatusWord(row);
          setWord(shown);
        })
        .catch(() => {
          // The header stands: an unreadable listing is not a reason to tell
          // the reader their session is paused, nor to say it stopped being.
        })
        .finally(() => {
          busy = false;
        });
    };
    /** A poke, floored — and a poke that lands inside the floor is not dropped,
     *  it is DEFERRED to the end of it. The one announcement that matters most
     *  (the comeback being scheduled) can easily land a second after a read. */
    const poke = () => {
      if (timer !== null) return;
      const wait = gap - (now() - last);
      if (wait <= 0) {
        read(true);
        return;
      }
      timer = setTimeout(() => {
        timer = null;
        if (live) read(true);
      }, wait);
    };
    read(false);
    window.addEventListener(TASKS_CHANGED_EVENT, poke);
    const every = setInterval(() => {
      if (live && shown) poke();
    }, recheck ?? LIMIT_RECHECK_MS);
    return () => {
      live = false;
      if (timer !== null) clearTimeout(timer);
      clearInterval(every);
      window.removeEventListener(TASKS_CHANGED_EVENT, poke);
    };
  }, [taskKey, fetchTasks, clock, floor, recheck]);
  return word;
}
