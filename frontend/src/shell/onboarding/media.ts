// The wizard's product videos: one short clip per step, recorded from the
// app itself, each with a same-name `.jpg` poster (StepVideo plays them).
//
// ONE place says where they live, so moving them to a CDN later is this
// constant and nothing else. Today they are served from the frontend's
// `public/onboarding/` folder (local dev only, gitignored), so a 404 is the
// normal case outside a dev checkout and StepVideo is built to survive it.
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
