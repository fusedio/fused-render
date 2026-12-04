// The wizard's product videos: one short clip per step, recorded from the
// app itself, each a VP9 `.webm` and an H.264 `.mp4` (`videoUrl` picks one)
// with a same-name `.jpg` poster (StepVideo plays them). To record them
// again: .claude/skills/recording-onboarding-videos.
//
// ONE place says where they live, so moving them to a CDN later is this
// constant and nothing else. They are committed in the frontend's
// `public/onboarding/` folder, which vite copies into shell-dist, so the
// wheel and the DMG ship them and the wizard plays them offline. (They were
// gitignored at first, and a release build had none: every panel was empty.)
// StepVideo still survives a 404.
// Under the shell's own static base (vite `base`, /static/shell-dist/): the
// files are `frontend/public/onboarding/*`, and a bare `/onboarding/...` is
// the wizard's own route, which answers 404 for a file.
export const ONBOARDING_MEDIA_BASE = `${import.meta.env.BASE_URL}onboarding`;

/** Every clip there is. A step names one of these (StepFrame `video`). */
export const VIDEO_NAMES = ["compose", "canvases", "canvas", "tasks", "community", "home", "play", "remote"] as const;
export type VideoName = (typeof VIDEO_NAMES)[number];

// VP9 `.webm` FIRST, H.264 `.mp4` AS THE FALLBACK (2026-12-03: the released
// app showed posters only). The packaged mac app renders in its bundled
// Chromium engine, a CEF binary distribution, and those are built WITHOUT
// proprietary codecs: every H.264 clip failed to load there and StepVideo
// fell back to the poster. VP9 is royalty-free and plays there and in every
// current browser. But a Mac without that engine (macOS 11, which CEF 139
// does not support, and every Intel Mac) renders in WKWebView, and an older
// WebKit plays no WebM at all, so the mp4 stays for whatever cannot play the
// webm. Picked once per page, by what the engine says it can play; one `src`
// on the element, not `<source>` children (StepVideo needs `error` on it).
const VP9 = 'video/webm; codecs="vp9"';

let videoExt: "webm" | "mp4" | null = null;

function pickExt(): "webm" | "mp4" {
  if (videoExt) return videoExt;
  let ext: "webm" | "mp4" = "webm";
  try {
    if (!document.createElement("video").canPlayType(VP9)) ext = "mp4";
  } catch {
    // No DOM (a test): the webm.
  }
  videoExt = ext;
  return ext;
}

export function videoUrl(name: VideoName): string {
  return `${ONBOARDING_MEDIA_BASE}/${name}.${pickExt()}`;
}

export function posterUrl(name: VideoName): string {
  return `${ONBOARDING_MEDIA_BASE}/${name}.jpg`;
}
