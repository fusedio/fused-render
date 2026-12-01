// The right half of the split frame: a product clip inside a window-shaped
// panel that bleeds off the right edge (styles/onboarding.css `.ob-window`).
//
// It plays ONCE and holds its last frame — no `loop`: a clip that restarts
// while the user reads the left side pulls the eye back every few seconds.
// Muted and `playsInline`, so autoplay is allowed everywhere.
//
// Three ways it degrades, quietly:
//   * prefers-reduced-motion → the poster, never the clip;
//   * the clip fails to load (the files are dev-only today, media.ts) → the
//     poster;
//   * the poster fails too → nothing but the empty panel. Never a
//     broken-media icon.
//
// Keyed on `name`: a new clip (the Start step swaps clips with the pick) is a
// new element, so it plays from the top and forgets the last one's failure.
import { useEffect, useState } from "react";

import { posterUrl, videoUrl, type VideoName } from "./media";

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => window.matchMedia?.(REDUCED_MOTION).matches ?? false);
  useEffect(() => {
    const mq = window.matchMedia?.(REDUCED_MOTION);
    if (!mq) return;
    const on = () => setReduced(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return reduced;
}

function Clip({ name, still }: { name: VideoName; still: boolean }) {
  const [videoFailed, setVideoFailed] = useState(false);
  const [posterFailed, setPosterFailed] = useState(false);
  if (!still && !videoFailed) {
    return (
      <video
        // `src` on the element, not a <source> child: only then does a failed
        // load fire `error` on the video itself.
        src={videoUrl(name)}
        poster={posterFailed ? undefined : posterUrl(name)}
        autoPlay
        muted
        playsInline
        preload="auto"
        onError={() => setVideoFailed(true)}
      />
    );
  }
  if (posterFailed) return null;
  return <img src={posterUrl(name)} alt="" onError={() => setPosterFailed(true)} />;
}

export function StepVideo({ name }: { name: VideoName }) {
  const still = useReducedMotion();
  // Decorative: the step's title and controls say everything; the clip shows it.
  return (
    <div className="ob-window" aria-hidden>
      <Clip key={name} name={name} still={still} />
    </div>
  );
}
