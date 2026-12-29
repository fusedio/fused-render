import { createContext } from "react";

/** The id of the wake break that draws the "New" line (decided once at opening,
 *  chatSeen `wakeNewId`), or null. A context so memoized turn rows need no prop. */
export const WakeNewContext = createContext<string | null>(null);
