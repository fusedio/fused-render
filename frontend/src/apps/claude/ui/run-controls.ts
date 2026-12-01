// The run controls a live row may offer. Transcript provides this while the
// running call can go to the background; every row that names that call
// (LiveTail, a running subagent card) draws the same `BackgroundHint`, and the
// transcript draws one of its own only when no row claimed it.
import { createContext, useContext } from "react";

export interface RunControls {
  /** The running call that "background" would act on. */
  toolUseId: string;
  title: string;
  onBackground: () => void;
  /** A row that draws the hint claims it (returns the release), so the
   *  working line's fallback hint shows only when no row did. */
  claim?: () => () => void;
}

export const RunControlsContext = createContext<RunControls | null>(null);
export const useRunControls = () => useContext(RunControlsContext);
