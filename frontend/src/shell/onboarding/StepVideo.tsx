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
// A NEW CLIP CROSSFADES IN (2026-12-02: the panel blinked on every step).
// The window outlives the steps (frame.tsx RightPanel), and each clip is a
// LAYER stacked in it: a new one waits, invisible, until it has a frame to
// show (`loadeddata`; the poster's `load`), then fades in over the old one
// (350ms, `.ob-layer`), and the old one is dropped once it is covered. So no
// empty <video> and no poster-then-clip swap is ever on screen. The <video>
// carries no `poster`: the poster would show until playback starts and then
// pop to the clip's first frame. A layer with nothing at all to show (clip
// and poster both 404, the normal case outside a dev checkout) still
// "arrives": its opaque background fades in, so the old clip fades out to
// the empty panel rather than staying.
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { posterUrl, videoUrl, type VideoName } from "./media";

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

/** The layer's fade (`.ob-layer`'s transition), after which the layers under
 *  it are dropped. A timer, not `transitionend`: under reduced motion there
 *  is no transition to end. */
const FADE_MS = 350;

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

/** One clip (or its poster) in its own layer, hidden until `onReady`. */
function Clip({
  name,
  still,
  shown,
  onReady,
}: {
  name: VideoName;
  still: boolean;
  shown: boolean;
  onReady: () => void;
}) {
  const [videoFailed, setVideoFailed] = useState(false);
  const [posterFailed, setPosterFailed] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const useVideo = !still && !videoFailed;
  const ready = useRef(onReady);
  ready.current = onReady;
  // Already has a frame (a cached file) by the time this commits: the event
  // may have fired before React was listening.
  useLayoutEffect(() => {
    if (useVideo ? (videoRef.current?.readyState ?? 0) >= 2 : imgRef.current?.complete && imgRef.current.naturalWidth > 0) {
      ready.current();
    }
  }, [useVideo]);
  // Nothing to show at all: arrive empty, covering the old clip.
  useEffect(() => {
    if (!useVideo && posterFailed) ready.current();
  }, [useVideo, posterFailed]);
  return (
    <div className="ob-layer" data-shown={shown || undefined}>
      {useVideo ? (
        <video
          ref={videoRef}
          // `src` on the element, not a <source> child: only then does a
          // failed load fire `error` on the video itself.
          src={videoUrl(name)}
          autoPlay
          muted
          playsInline
          preload="auto"
          onLoadedData={() => ready.current()}
          onError={() => setVideoFailed(true)}
        />
      ) : posterFailed ? null : (
        <img
          ref={imgRef}
          src={posterUrl(name)}
          alt=""
          onLoad={() => ready.current()}
          onError={() => setPosterFailed(true)}
        />
      )}
    </div>
  );
}

interface Layer {
  id: number;
  name: VideoName;
  shown: boolean;
}

let layerIds = 0;

export function StepVideo({ name }: { name: VideoName }) {
  const still = useReducedMotion();
  const [layers, setLayers] = useState<Layer[]>(() => [{ id: ++layerIds, name, shown: false }]);
  // A NEW CLIP: one layer on top, hidden until it has a frame. Only the
  // shown layer under it is kept: a clip still loading that was already
  // replaced (two quick step changes) is dropped unseen. Back to the clip
  // already shown: the pending ones go and that one simply stays.
  const top = layers[layers.length - 1];
  if (top.name !== name) {
    const shown = layers.filter((l) => l.shown);
    const keep = shown.length ? [shown[shown.length - 1]] : [];
    setLayers(keep[0]?.name === name ? keep : [...keep, { id: ++layerIds, name, shown: false }]);
  }
  const reveal = (id: number) =>
    setLayers((ls) => (ls.some((l) => l.id === id && !l.shown) ? ls.map((l) => (l.id === id ? { ...l, shown: true } : l)) : ls));
  // Once the newest shown layer has faded in, the ones under it go.
  let newestShown = -1;
  for (let i = layers.length - 1; i >= 0; i--) {
    if (layers[i].shown) {
      newestShown = i;
      break;
    }
  }
  const coveredBy = newestShown > 0 ? layers[newestShown].id : null;
  useEffect(() => {
    if (coveredBy === null) return;
    const t = window.setTimeout(
      () =>
        setLayers((ls) => {
          const at = ls.findIndex((l) => l.id === coveredBy);
          return at > 0 ? ls.slice(at) : ls;
        }),
      still ? 0 : FADE_MS,
    );
    return () => window.clearTimeout(t);
  }, [coveredBy, still]);
  // Decorative: the step's title and controls say everything; the clip shows it.
  return (
    <div className="ob-window" aria-hidden>
      {layers.map((l) => (
        <Clip key={l.id} name={l.name} still={still} shown={l.shown} onReady={() => reveal(l.id)} />
      ))}
    </div>
  );
}
