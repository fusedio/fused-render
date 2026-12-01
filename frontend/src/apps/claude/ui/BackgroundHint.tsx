// "[⌃B] background": the always-visible control for a call that can go to the
// background. Muted meta on the row that names the call (never hover-only): a
// keycap plus the word; the normal ink on hover / focus.
import { useLayoutEffect, type KeyboardEvent, type MouseEvent } from "react";

import type { RunControls } from "./run-controls";

const isMac = () => typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform || "");

/** A Ctrl chord's label: "⌃B" on a Mac, "Ctrl+B" elsewhere. */
export const ctrlKeyLabel = (letter: string) => (isMac() ? `⌃${letter}` : `Ctrl+${letter}`);

const keyLabel = () => ctrlKeyLabel("B");

/** The hint's label: a keycap, then the word. */
export const backgroundHintLabel = () => (
  <>
    <kbd className="bg-hint-key">{keyLabel()}</kbd>
    <span className="bg-hint-word">background</span>
  </>
);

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
        aria-label={`Run in background (${keyLabel()})`}
        onClick={fire}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") fire(e);
        }}
      >
        {backgroundHintLabel()}
      </span>
    );
  }
  return (
    <button
      type="button"
      className={cls}
      title={controls.title}
      aria-label={`Run in background (${keyLabel()})`}
      onClick={controls.onBackground}
    >
      {backgroundHintLabel()}
    </button>
  );
}

export default BackgroundHint;
