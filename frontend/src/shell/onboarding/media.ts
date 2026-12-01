// The wizard's product videos: one short clip per step, recorded from the
// app itself, each with a same-name `.jpg` poster (StepVideo plays them).
//
// ONE place says where they live, so moving them to a CDN later is this
// constant and nothing else. Today they are served from the frontend's
// `public/onboarding/` folder (local dev only, gitignored), so a 404 is the
// normal case outside a dev checkout and StepVideo is built to survive it.
export const ONBOARDING_MEDIA_BASE = "/onboarding";

/** Every clip there is. A step names one of these (StepFrame `video`). */
export const VIDEO_NAMES = ["compose", "canvases", "canvas", "tasks", "community", "home", "play"] as const;
export type VideoName = (typeof VIDEO_NAMES)[number];

export function videoUrl(name: VideoName): string {
  return `${ONBOARDING_MEDIA_BASE}/${name}.mp4`;
}

export function posterUrl(name: VideoName): string {
  return `${ONBOARDING_MEDIA_BASE}/${name}.jpg`;
}
