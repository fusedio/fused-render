// "background  ⌃B": the always-visible control for a call that can go to the
// background. Never hover-only; a muted pill at rest, the normal ink on hover.
import { useLayoutEffect } from "react";

import type { RunControls } from "./run-controls";

const isMac = () => typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform || "");

export function BackgroundPill({ controls, className = "", claim = true }: { controls: RunControls; className?: string; claim?: boolean }) {
  const claimFn = controls.claim;
  useLayoutEffect(() => (claim && claimFn ? claimFn() : undefined), [claim, claimFn]);
  return (
    <button type="button" className={("bg-pill " + className).trim()} title={controls.title} onClick={controls.onBackground}>
      <span>background</span>
      <kbd>{isMac() ? "\u2303B" : "Ctrl+B"}</kbd>
    </button>
  );
}

export default BackgroundPill;
