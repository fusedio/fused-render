// "⌃B to background": the always-visible control for a call that can go to the
// background. Plain muted meta text on the row that names the call (never
// hover-only, no chrome); the normal ink and an underline on hover / focus.
import { useLayoutEffect, type KeyboardEvent, type MouseEvent } from "react";

import type { RunControls } from "./run-controls";

const isMac = () => typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform || "");

export const backgroundHintText = () => (isMac() ? "⌃B" : "Ctrl+B") + " to background";

export function BackgroundHint({
  controls,
  className = "",
  claim = true,
  inline = false,
}: {
  controls: RunControls;
  className?: string;
  claim?: boolean;
  /** Drawn inside another button (a subagent card): a `span role=button`, since
   *  a button may not nest in a button; its click never reaches the card. */
  inline?: boolean;
}) {
  const claimFn = controls.claim;
  useLayoutEffect(() => (claim && claimFn ? claimFn() : undefined), [claim, claimFn]);
  const cls = ("bg-hint " + className).trim();
  if (inline) {
    const fire = (e: MouseEvent | KeyboardEvent) => {
      e.stopPropagation();
      e.preventDefault();
      controls.onBackground();
    };
    return (
      <span
        role="button"
        tabIndex={0}
        className={cls}
        title={controls.title}
        onClick={fire}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") fire(e);
        }}
      >
        {backgroundHintText()}
      </span>
    );
  }
  return (
    <button type="button" className={cls} title={controls.title} onClick={controls.onBackground}>
      {backgroundHintText()}
    </button>
  );
}

export default BackgroundHint;
