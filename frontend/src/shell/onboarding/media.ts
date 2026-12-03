// The wizard's product videos: one short clip per step, recorded from the
// app itself, each with a same-name `.jpg` poster (StepVideo plays them).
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

export function videoUrl(name: VideoName): string {
  return `${ONBOARDING_MEDIA_BASE}/${name}.mp4`;
}

export function posterUrl(name: VideoName): string {
  return `${ONBOARDING_MEDIA_BASE}/${name}.jpg`;
}
