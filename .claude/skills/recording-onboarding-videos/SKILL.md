---
name: recording-onboarding-videos
description: Use when re-recording, adding or fixing the onboarding wizard's step clips (frontend/public/onboarding/*.webm/.mp4/.jpg) — after a layout or design change makes them stale, when a clip leaks private data, or when the Home step's Finish animation no longer lands on the real Home. Covers the isolated dev server and flags, the Playwright recorder with drawn cursor and privacy scrubs, the frame-by-frame canvas zoom, the VP9 + H.264 encode, installing the files, and every trap hit so far.
---

# Recording the onboarding videos

The wizard (`frontend/src/shell/onboarding/`) shows one short product clip per step in the right half (`StepVideo.tsx`, names in `media.ts` `VIDEO_NAMES`). Each clip is recorded from the app itself in headless Chrome, scrubbed of private data, and shipped as **three files**:

| file | why |
|---|---|
| `<name>.webm` (VP9) | the packaged mac app renders in a bundled CEF build **without proprietary codecs**: no H.264 there |
| `<name>.mp4` (H.264) | WKWebView fallback (Intel Macs, macOS 11, older WebKit plays no WebM) |
| `<name>.jpg` | poster = the clip's LAST frame (StepVideo plays once and holds the last frame; reduced motion shows only this) |

`media.ts` picks webm or mp4 once per page with `canPlayType('video/webm; codecs="vp9"')`. They are committed in `frontend/public/onboarding/` (vite copies them into shell-dist, so wheel + DMG ship them). Never gitignore them: a release once shipped with none.

All scripts are in `scripts/` next to this file.

## The clips

| clip (file name) | step(s) using it | recorder clip | what it shows |
|---|---|---|---|
| `compose` | Start (local pick) | `compose` | `/apps`, types "A dashboard of the CSVs in my Downloads folder" in the composer |
| `canvas` | Start (workbench pick) | **`canvas-frames.js`** | `/canvases/prod/H3_LiDAR_Manhattan?focus=canvas`, zooms INTO the canvas 21% → 46% |
| `canvases` | Sign in | `canvases` | `/canvases?env=prod`, eased scroll 420px |
| `tasks` | Agent (all states) | `tasks` | `/tasks`, eased scroll 360px |
| `community` | Tools | `community` | `/marketplace`, 14 s load, eased scroll 520px |
| `play` | Models | `play` | `/ai-models/playground`, pointer hovers down the model list |
| `home` | Disk Access | `search` | `/home`, types "parquet" in Search your files, ArrowDown ×4 |
| `remote` | S3 indexes | `s3` | `/explorer/view/s3%3A`, Open `fused-asset` → `census` |

`grep -n 'video=' frontend/src/shell/onboarding/*.tsx` is the source of truth for which step uses which clip. Steps that draw their own right half (`panel=`: Home's `HomePreview`, Updates' `NewsletterPreview`) have no clip.

## 1. An isolated dev server, flags on

Use the `setting-up-dev-env` skill for the worktree and dev.sh basics. On top of that, the recording env must be **isolated** (its own prefs, onboarding state and canvas clones, so nothing touches the owner's real setup) and must **not inherit** the chat's `FUSED_RENDER_*` variables. An inherited `FUSED_RENDER_CANVASES_DIR` beats `FUSED_RENDER_DIR`; see the dev-server inherited env trap.

```bash
S=<scratchpad>   # anything outside the repo
mkdir -p $S/onb-home $S/onb-ws/canvas
nohup env -u FUSED_RENDER_WORKBENCH_PLUGIN_DIR -u FUSED_RENDER_FUSED_CLI_DIR -u FUSED_RENDER_CANVASES_DIR \
  -u FUSED_RENDER_DESKTOP_INSTANCE_ID -u FUSED_RENDER_DESKTOP_INSTANCE_TOKEN -u FUSED_RENDER_ORIGIN \
  -u FUSED_RENDER_WORKSPACE_DIR -u FUSED_RENDER_HOME_DIR -u FUSED_RENDER_SKILL_PLUGIN_DIR \
  FUSED_RENDER_HOME=$S/onb-home FUSED_RENDER_DIR=$S/onb-ws FUSED_RENDER_CANVASES_DIR=$S/onb-ws/canvas \
  scripts/dev.sh --no-browser > $S/dev.log 2>&1 &
until grep -q "built in" <(tail -3 $S/dev.log); do sleep 2; done   # vite's first build
```

Read the port from `dev.log` (`ORIGIN=http://127.0.0.1:<port>` below). The Fused sign-in is shared from `~/.fused`, so canvases and S3 work without logging in again.

Then set the prefs. **Every experimental flag on except Spotlight** (owner, 2026-12-03). List the current flags from `fused_render/shell/prefs.py` and `frontend/src/shell/settings/registry.ts`, because the set changes:

```bash
H='-H X-Fused:1 -H Content-Type:application/json'
curl -s $H -X PUT $ORIGIN/api/prefs -d '{"rail_extras_enabled":true,"workspace_tabs_enabled":true,"rail_section_cap_enabled":true,"experts_enabled":true,"chromium_windows_enabled":true,"spotlight_apps_enabled":false,"canvases_enabled":true,"workbench_env":"unstable","indexing_enabled":true}'
curl -s $H -X POST $ORIGIN/api/onboarding/complete     # Home renders instead of the wizard
curl -s $H -X POST $ORIGIN/api/canvases/clone -d '{"name":"H3_LiDAR_Manhattan","env":"prod"}'
```

- `workbench_env: "unstable"` is what lists the `fused-asset` bucket on the S3 page. The scrubs rename "Unstable" to "Fused".
- `indexing_enabled` gives the Home search clip real file hits.
- Turn indexing back off afterwards if the owner will use this env.

Driver: `cp -R scripts $S/rec && cd $S/rec && npm install` (playwright-core 1.56, uses the system Chrome via `channel: 'chrome'`). Don't `npm install` inside the repo copy.

## 2. Record the page clips

```bash
cd $S/rec
ORIGIN=$ORIGIN OUT=$S/rec/out node record.js compose,canvases,tasks,community,play,search,s3
for c in compose canvases tasks community play; do OUT=$S/rec/out ./encode.sh $c $c; done
OUT=$S/rec/out ./encode.sh search home
OUT=$S/rec/out ./encode.sh s3 remote
```

How `record.js` works:
- **Viewport:** 1280×801, dark, 1x. One fresh context per clip, with `recordVideo`. The "acted span" (start/end seconds) is written to `<clip>-meta.json`, and `encode.sh` trims to it, so page loading is never in the clip.
- **Tabs mode:** every page is a tab in an `iframe.ws-frame`. `tab(p)` returns the visible one's frame, and all locators and scrolls run there. Coordinates passed to `p.mouse` are top-page coordinates.
- **Drawn cursor:** headless Chrome paints no pointer. `init.js` draws one in the top frame, and each iframe forwards its pointer up through `frameElement` offsets. `p.mouse.move(..., {steps: 28})` glides it.
- **Parking:** the pointer is parked at (62, 760) before acting. That is below the 713px crop line, so it is invisible, and it hovers nothing; a pointer left over a row leaked its tooltip or hover card.
- **Scrolling:** a one-way cubic ease of the tab's biggest scroller. It ends where it stops, so the last frame (the poster) is a settled screen.
- **Tours:** `closeTour` dismisses driver.js popovers.
- **Encode:** crop 1280×713 from the top, scale to 1120×624, 20 fps. mp4: x264 slow crf 24 faststart. webm: VP9 crf 33. jpg: last frame. Plus a 4×3 contact sheet (`final/<name>-sheet.png`) to review.

## 3. The canvas clip: frame by frame

Video capture of the canvas page **stalls while the Workbench embed is busy** (UDFs running), so a recorded zoom jumps late. `canvas-frames.js` takes one screenshot per zoom step instead, and `encode-canvas.sh` lays the frames out at exact timing: 0.8 s hold, 0.1 s per step, 2.5 s end hold, about 9.7 s in total.

```bash
ORIGIN=$ORIGIN OUT=$S/rec/out node canvas-frames.js     # "start zoom 21% / end zoom 46% / restored zoom 21%"
OUT=$S/rec/out ./encode-canvas.sh
```

- **Zoom the canvas, not the page** (owner): ctrl+wheel inside the embed (d3-zoom: factor = 2^(0.02·−deltaY) with ctrl), 64 sin-eased steps totalling ×2.2, about the background point (795, 300). Over a map widget the wheel is eaten by the map, so pick a point on the bare canvas.
- **Restoring the view:** the exact inverse zoom afterwards puts the saved viewport back. The clone's `canvas.toml` `[canvas.viewport]` syncs to the server, so check it's unchanged after the run (`grep -A3 'canvas.viewport' $S/onb-ws/canvas/prod/*/H3_LiDAR_Manhattan/canvas.toml`).
- **"Confirm map operation" prompt:** the embed raises this on load. `init.js` hides it and never answers it.
- **Check the header before recording:** it should read In sync / Published, with no **"Upstream changes"** chip. That chip looked bad in the clip. Resolving it updates the owner's real canvas on fused.io, so ask first. In 2026-12 the owner said to update the canvas.
- Do not use `concat` with per-file durations for the frames. It drifted (9 s planned came out 11.6 s); the numbered symlink sequence is exact.

## 4. Review every clip before installing

Read each `final/<name>-sheet.png` and `final/<name>.jpg`. Look for:
- **Leaks:** real task titles, replies or project names; emails; the `fused-users` bucket or its totals; hover cards or tooltips with real data.
- **Visible pointer:** it must only show where the clip acts.
- **Bad final frame:** a spinner, skeleton bars or a half-loaded state.
- **Oddities:** wrong theme or stray dialogs.

What the scrubs in `init.js` do:
- **Tasks page:** replaces titles and replies with `DEMO`/`REPLY` and project chips with `PROJ`. It skips rows inside `.hw-task-rows, .files-home`, where a chip write once landed over the status icons.
- **Home Tasks widget:** titles become `DEMO`, replies are cleared.
- **S3 page:**
  - hides the `fused-users` row;
  - changes "2 buckets" to "1 bucket" and "Unstable" to "Fused";
  - replaces the object count `99x,xxx` with `697,516` and `24 TB` with `23 TB`, so the totals match the one visible bucket.

When a page changes, re-check its scrub selectors. A selector that matches nothing fails silently.

## 5. Install, view, ship

```bash
cp $S/rec/out/final/{compose,canvases,canvas,tasks,community,home,play,remote}.{webm,mp4,jpg} frontend/public/onboarding/
cp frontend/public/onboarding/* fused_render/static/shell-dist/onboarding/    # the watcher does not always copy public/
curl -s $ORIGIN/static/shell-dist/onboarding/canvas.webm | md5; md5 -q frontend/public/onboarding/canvas.webm   # must match
```

- **Never run `vite build`:** the dev.sh watcher owns shell-dist. Typecheck with `npx tsc --noEmit -p frontend`.
- **Seeing a step:** `$ORIGIN/onboarding?step=<id>`. The track comes from saved state: Updates, Tools and Models are local-track only, Sign in and S3 indexes workbench-only. To switch tracks, open `?step=about` and answer the question. A bare `/onboarding` on a finished setup opens the last step.
- **Shipping:** commit the 24 files on a branch and open a PR. They total about 7 MB.

## 6. When the app layout changes: the Finish animation

The Home step's Finish morphs the right-half preview into the **real Home** (`HomeLive.tsx`, `handoff.ts`). Its target box must match where Home actually lands:
- **Tabs mode:** box = left 48 (icon rail, `SIDEBAR_RAIL_WIDTH`), top 36 (tab strip, `WS_STRIP_H`), width W − 96 (both 48px rails), height H − 58 (strip + 22px status bar).
- **How it finds Home:** `homeFrame()` returns the visible `iframe.ws-frame` and `homePage()` returns `.files-home` inside it. Without tabs it falls back to `#content > .files-home`.

If the rails, strip, status bar or the way pages host Home change, update `homeBox` and `homeRect` in `HomeLive.tsx` and the waits in `handoff.ts`. Then measure:

```bash
for s in "1280 720" "1440 900" "1728 1000" "2560 1300"; do set -- ${=s}; ORIGIN=$ORIGIN OUT=$S/rec/out W=$1 H=$2 node check-finish.js; done
```

- **Pass:** "landed preview" equals "real home" (the box), press → cover gone is about 0.75 s, and "long tasks" is empty.
- **No writes:** the checker answers every non-GET `/api` call in the page, so nothing is written to the server. `FAKE=local|workbench` picks the track.

## Traps (all hit once)

- **Hover leaks:** a parked pointer over the Super Bot face showed its hover card, and one over a Home task row leaked a real title in its tooltip. Park below the crop at (62, 760).
- **S3 totals:** the totals still counted the hidden bucket until the number scrubs were added.
- **Missing `fused-asset`:** the S3 page lacked the bucket until `workbench_env` was set to `unstable`.
- **Canvas zoom:** the wheel over a map widget zoomed the map, not the canvas. The video then stalled and the zoom jumped late, which is why the canvas clip is frame by frame.
- **CEF and H.264:** the released app showed posters only (no H.264 in CEF). That is why there are two formats; keep both.
- **Shell-dist sync:** the vite watcher did not copy changed `public/` files into shell-dist, so copy them by hand and compare md5s.
