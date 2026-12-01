// The run controls a live row may offer. Transcript provides this while the
// running call can go to the background; LiveTail reads it, so the control sits
// on the row that says what is running instead of on a second status line.
import { createContext, useContext } from "react";

export interface RunControls {
  /** The running call that "background" would act on. */
  toolUseId: string;
  title: string;
  onBackground: () => void;
}

export const RunControlsContext = createContext<RunControls | null>(null);
export const useRunControls = () => useContext(RunControlsContext);
