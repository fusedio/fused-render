# The Chromium engine for macOS app windows

The desktop app's windows are drawn by Chromium (the Chromium Embedded
Framework, CEF) by default: **Preferences → Experimental flags → Chromium
engine for windows** is on unless turned off, and the DMG ships the engine
(D1415). Every *new* app window is Chromium once the engine is on disk and
loaded into the process; anything short of that (off, a build that carries no
engine, a failed load) makes a new window a `WKWebView` as before. Everything around the
view is unchanged: the same `NSWindow`, main menu, Dock icon, ⌘-shortcuts,
titlebar buttons, focus-or-open and saved frames. The menu-bar dock, the
launcher, the pinned popover and the recording pill stay on WebKit.

Why: WebKit's rendering performance on heavy apps (WebGL terminals, maps,
three.js) is the complaint; Chromium's compositor and ANGLE-on-Metal WebGL are
the fix. Why not the user's Chrome: Chrome has no embeddable view, and macOS
cannot host another process's window inside ours, so "our window, our Dock,
our shortcuts" means the engine lives in our process. CEF is the only Chromium
build made for that.

## How it ships

**The DMG carries the engine, built with the app** (D1415). `scripts/build_dmg.sh`
step 4e-bis runs `fused_render/chromium/native/build.sh` (CMake + the CEF
binary distribution `manifest.json` names), seats the output at
`<App>.app/Contents/Frameworks/FusedChromium/` and moves its `engine.json` to
`Contents/Resources/chromium-engine.json` (only bundles may sit in a Frameworks
subdirectory: strict sealing refuses plain files there). Step 5 signs the
engine as bundles, inside out, with Chromium's helper entitlements. Nothing is
downloaded, pinned or published separately; the engine's version is the app's
(the off-by-default engine store, "Engines by macOS version" below, is the
one exception).
The Intel DMG ships none (the manifest pins no x86_64 CEF) and its windows stay
WebKit; the row there reads off and disabled.

| Piece | Where |
|---|---|
| CEF version + the CDN's sha1 of its tarball | `fused_render/chromium/manifest.json` |
| Locator: where the engine is, whether it is usable, which engine a new window gets (OS-neutral, tested everywhere) | `fused_render/chromium/__init__.py` |
| PyObjC side: loads the framework, answers the view's delegate | `fused_render/chromium/mac.py` |
| The window layer's engine choice (per window, at open) | `fused_render/mac_window.py` (`engine_for_new_window`) |
| Preference and status | `fused_render/shell/prefs.py` (`chromium_windows_enabled`, `GET /api/prefs/chromium`) |
| Preferences row | `frontend/src/shell/settings/general.tsx` (`ChromiumWindowsControl`) |
| "Reopen windows" (open windows keep their engine; `stale_windows` counts the ones on the other engine) | `POST /api/prefs/chromium/reopen-windows` → `WindowManager.reopen_all`: close all, one Home window |
| Build + seat + sign | `scripts/build_dmg.sh` steps 4e-bis and 5 |
| The native framework source and its build script | `fused_render/chromium/native/` |

A dev checkout (`python -m fused_render.app`) has no bundle: run
`native/build.sh arm64` once and point `FUSED_RENDER_CHROMIUM_ENGINE_DIR` at
`native/out/FusedChromium`. The Chromium profile is
`<base home>/chromium/profile/` for every host (browser profiles' stores
are folders inside it: "Browser profiles" below).

Rules the window layer follows:

* The preference is read at **every window open**, never once at boot. An
  open window keeps the engine it was born with. Default on; `false` in
  prefs.json opts out.
* A window is Chromium only when the preference is on **and** the engine is on
  disk for this arch and CEF (`engine.json`) **and** the framework loaded into
  this process. Anything short of that is WebKit, silently (logged at WARNING
  when the load fails).
* CEF initialises once per process and cannot restart. Turning the preference
  off closes nothing and stops nothing; the next window is WebKit. The engine
  is shut down at quit (`WindowManager.shutdown_engines`).
* Chromium's localStorage is not WebKit's: the shell's client-side state
  (sidebar width, last tab) is per engine. Server-side state is shared.

## What a Chromium window does differently

* `evaluateJavaScript` cannot return a value (CEF has no synchronous eval
  outside DevTools). Every caller in this app passes no completion handler.
  What needs a value back calls `callDevToolsMethod:paramsJSON:completionHandler:`
  (any DevTools protocol method, its result as JSON text, on the main
  thread): the canvas layout picture (`canvas_layout_shot_mac`, D1613) uses
  `Emulation.setDeviceMetricsOverride`, `Page.navigate`, `Runtime.evaluate`
  and `Page.captureScreenshot`. A view registers its DevTools observer on
  first call only, so a window's view carries none.
* `window.print()` and ⌘P run Chromium's own print flow (the system panel
  included); it prints the frame that asked.
* "Inspect Element" opens Chromium DevTools in its own window.
* The right-click menu is built by the framework (CEF ships none for links or
  images) and curated by the same `window_policy.context_menu_item` rule under
  WebKit's identifiers, so "Open Link in Browser" reads the same.
* Camera / microphone / geolocation from our own origin are granted; from
  anything else denied (WebKit showed its own prompt for third-party media).
* The user agent carries `Chrome/<major>` plus the usual `FusedRender/<version>`
  marker, so the shell's in-app detection (`router.ts`) works unchanged.
* `window.webkit.messageHandlers.<name>.postMessage` exists in Chromium
  windows too: the renderer installs the shim (`FRCefApp::OnContextCreated`),
  so `theme.ts` needs no change.
* No macOS app sandbox for the renderer in v1 (`no_sandbox`): the sandbox
  needs `cef_sandbox.a` linked into the main executable, which is Python.
* A second app process on the same profile (a relaunch successor racing its
  predecessor) cannot start CEF; it logs the reason and uses WebKit for its
  lifetime.
* No login-keychain item (`--use-mock-keychain`): the profile's cookie
  encryption uses Chromium's fixed mock key, so the first window never asks
  for keychain access. The shared item every CEF app uses ("Chromium Safe
  Storage") did, and its name is compile-time in Chromium. The windows only
  ever show the local server, whose one cookie is the LAN pairing secret;
  file permissions guard the profile the way they guard the WKWebView store.

## Browser profiles (D1741 / SPEC BT-15)

The app's own pages use one store, the engine's global request context at
`chromium.profile_dir()`. A browser tab of a browser profile keeps its
cookies and site data in a store of its own, `<profile_dir()>/tab-<id>`
(`chromium.profile_engine_dir`; which store a tab gets is
`chromium.profile_store`, which asks `shell.browser_profiles.engine_store`
when that module is there):

* `-[FRChromiumView initWithFrame:engine:profilePath:]` (nil = the global
  store) makes a view on that store; `chromium.mac.make_view(frame,
  profile_path)` calls it. A store the engine refuses is no view, never
  the global store in its place. `chromium.mac.profiles_supported()` probes
  the selector: an engine without it puts every tab in the global store,
  and the page's `hello` says `profiles: false`.
* The engine keeps one `CefRequestContext` per store (a DIRECT child of
  `root_cache_path`, not `Default`, not dot-prefixed; `validProfilePath:`)
  with a user count, made on first use (`cache_path` = the store,
  `persist_session_cookies`), with the automatic-downloads defaults the
  global context gets at start-up repeated on it. Browsers are only created
  asynchronously on it (`CreateBrowserSync` on a fresh context crashed in
  #3018's spike).
* A popup lives in its opener's context (CEF's rule); `browser_views` makes
  its view for the opener's store, and the framework drops a popup whose
  view names another store.
* A view lets go of its store when its browser closes (`OnBeforeClose`).
  A browser tab's view is out of its window when it closes, where CEF's
  standard close (performClose: on the window) reaches nothing: `DoClose`
  tears the browser's own NSView down on the next turn instead, so the
  browser is destroyed at once. `isProfileInUse:` then answers NO and,
  after a short grace for Chromium to close its files, the folder may be
  deleted (`chromium.mac.profile_in_use`).
* `chromium.mac` runs `shell.browser_profiles.before_engine_start(root)`
  (when it exists) before CEF starts: the one-time Personal cookie copy and
  deleting stores marked deleted happen while no context holds them.
* Site permission answers are kept per (profile, origin, kind).

Checked natively (2026-12-21, CEF 139 arm64, a dev build in an off-screen
window): a cookie and localStorage set in profile A are absent in B and in
the global store; a second view and a popup of A see them; they survive
closing every A view; once A's last view closed nothing under its store is
open and the folder deletes cleanly, a new A starting signed out.

## Engines by macOS version (D1762, groundwork, off by default)

The manifest's `engines` lists OUR packaged engine builds; one rule
(`chromium.engines.choose_engine`) picks the entry whose macOS range holds the
Mac, the highest `min_macos` first:

| macOS | Engine |
|---|---|
| 11 and older | none: WebKit windows, no browser tabs |
| 12, 13, 14, 15, 26 | `cef150-codecs` (its own floor, `min_macos: "12.0"`, from the built CEF) |

`cef139` (`max_macos: "12"`) is chosen for 12.x only when the newest entry
needs 13 (e.g. a CEF 158 build): setting a build's `min_macos` is the whole
switch, no code.

Where the engine comes from (`chromium.current`):

1. `FUSED_RENDER_CHROMIUM_ENGINE_DIR` (dev), always;
2. the engine inside the app, when it suits the Mac (the manifest's top-level
   `min_macos`) and its engine.json matches: it wins;
3. the **engine store** `<base home>/chromium/engines/<id>-<cef_version>/`,
   only with `browser_engine_download_enabled` on and only when its
   `record.json` names the chosen entry's exact sha256.

`chromium.engine_fetch.start_if_needed()` runs after the server is up. With
the preference on, nothing suitable on disk and the chosen entry published
(`url`, `sha256`, `size` set; all are null today, so nothing is fetched), one
daemon thread downloads the archive to `.partial/` (resumes with an HTTP
Range of the same url + sha256), checks size and sha256, unpacks it with the
tar `data` filter into `.tmp-…`, checks engine.json names the entry's CEF and
arch, checks every bundle is validly signed with the running app's Team ID
(when the app has one), writes `record.json`, and renames the folder into
place. Offline it retries every minute; any failure leaves no engine folder.
The store outlives app updates. After an engine from the store starts, other
engines nobody used for 3 days and stale temp folders are removed (branch
installs share the store).

What the person sees (`chromium_windows.engine.download` in
`GET /api/prefs/chromium`, `frontend/src/platform/lib/browser-engine.ts`): a
browser tab with no view and the "Chromium engine for windows" row say
"Getting the browser engine… N%" (Browser tabs work once it's ready.
Everything else works now.), "You're offline" or "Couldn't get the browser
engine" with Try again (`POST /api/prefs/chromium/engine/retry`). When it is
ready, new windows use it at once; open windows are WebKit, so a browser tab
says "The browser engine is ready" with Restart now (the D1749 relaunch,
`relaunch?reason=browser`, now also taken when `engine_fetch.waiting_for_restart`)
and the row shows its usual "Reopen windows" line.

**Sandbox: an engine outside the app bundle runs unsandboxed.** Tested
2026-12-23 on a CEF 158 build (off-screen probe, stand-in host app): a
sandboxed helper may read only the host process's own bundle
(`[NSBundle mainBundle]`); CEF's `main_bundle_path` does not change that. With
the sandbox forced, every store layout failed the same way
(`dlopen … file system sandbox blocked open()`, then
`GPU process isn't usable. Goodbye.`): the engine flat in the store, inside an
`.app`-style wrapper with `main_bundle_path` pointed at it, a symlink from the
host app into the store, and loading the framework before entering the
sandbox. A per-file read pass (`sandbox_extension_*`, private) reached the
renderer but not the GPU or network processes. So a fetched engine is
unsandboxed (#3113's check turns it off and logs why); sandboxed browsing
needs the engine inside the app bundle, or the browser process moved into an
app of its own. The same test found a bug in #3113: a non-`.app` host whose
engine sits inside some `.app` turns the sandbox on and crashes; the check
must compare against `[NSBundle mainBundle]` (patch handed over, not in this
branch).

**Release pipeline (described, not run).** `scripts/package_engine.sh
ENGINE_DIR ID OUT_DIR [--url URL]` turns a signed `build.sh` output into
`<id>-<cef>.tar.xz` (no AppleDouble files or xattrs, so the seals hold) and
the manifest entry (sha256, size, `min_macos` from the engine's own
Info.plist). Before upload the engine needs: every Mach-O and bundle signed
inside out with the app's Developer ID, hardened runtime, timestamp, and the
helper entitlements `build_dmg.sh` step 5 uses; a notarization submission of
a zip of `FusedChromium/` (`notarytool submit --wait`). Tickets cannot be
stapled to a tar and the download carries no quarantine flag, so Gatekeeper
does not assess it: the app's own Team ID check is what guards it. Then
upload the archive as a release asset, put url / sha256 / size into the
manifest, and release the app.

## Building the engine

Needs macOS, Xcode command line tools, cmake ≥ 3.21 (`brew install cmake`).

```
fused_render/chromium/native/build.sh arm64 [OUT_DIR]   # or x86_64
```

The script reads `cef_version` / `cef_sha1` from the manifest, fetches that
CEF binary distribution (`cef_binary_<ver>_macosarm64_minimal.tar.bz2` from
cef-builds.spotifycdn.com; cached in `native/.cef-cache`, verified against the
sha1 every run), builds `FusedChromium.framework` and the helper with CMake,
assembles

```
FusedChromium/
  FusedChromium.framework/                 our wrapper (FRChromiumEngine, FRChromiumView)
  Chromium Embedded Framework.framework/   CEF, re-laid out as Versions/A
  Fused Render Helper.app                   + (GPU) (Renderer) (Plugin) (Alerts)
  engine.json                              {cef_version, arch, app_version}
```

and ad-hoc signs it (enough to run from a checkout; the release signature is
`build_dmg.sh`'s). `build_dmg.sh` runs exactly this, so a DMG build on a Mac
without cmake ships no engine (a warning) and a release build without one
fails. The artifact must stay at minos ≤ 13.0 — `build_dmg.sh` step 4f refuses
the bundle otherwise (CEF 139 is 12.0).

**Bumping CEF**: set `cef_version` and the CDN's sha1 for arm64 in
`manifest.json`, build once locally to see it compile, release the app. CEF
tracks Chromium's four-week cycle; security patches are ours to roll.

## Status of this implementation

The Python, API and frontend halves are unit-tested on every OS (the delegate
is tested against stub `objc`/`AppKit` modules). The native framework compiles
and runs: the owner ran it on an Apple silicon Mac (2026-10-20/21), navigating canvases, Preferences and app
windows. Three things the first run fixed, all in `FRChromiumEngine.mm`:

* `main_bundle_path` is what every helper gets as `--main-bundle-path`;
  Chromium's `AmIBundled()` and the base bundle ID (the Mach rendezvous port
  every child looks up at start) both derive from it. A non-`.app` host
  (`python -m fused_render.app`) borrows the helper app as that bundle;
* the external message pump re-arms a timer at the maximum delay after every
  run (cefclient's fallback): CEF does not ask for a run for every task that
  becomes ready, and without it a navigation stalled after `OnBeforeBrowse`;
* `--use-mock-keychain`, so the first window never asks for keychain access.
* Chromium's automatic-downloads limiter (which WebKit never had) is set to
  "allow" for every origin at start-up (`FRCefApp::OnContextInitialized`):
  after a page's first download the limiter asks before the next one, and
  the answer is saved in the profile as a per-origin content setting. The
  first engine builds denied that prompt for any origin but our own, so a
  framed workbench canvas downloaded one file and then none — and because
  the denial was saved as BLOCK for https://www.fused.io, later builds that
  granted the prompt never saw it again (the limiter refuses a BLOCKed origin
  without asking). Start-up clears the saved per-origin answers
  (`profile.content_settings.exceptions.automatic_downloads`) and makes
  "allow" the default; the permission handler still grants
  `MULTIPLE_DOWNLOADS` as a fallback.
* Downloads are named the way Chrome names them: `name.ext`, then
  `name (1).ext`, `name (2).ext` … (`window_policy.download_destination`),
  with names of downloads still in flight reserved so two quick downloads of
  the same file never share one.

Not yet exercised:

* ⌘-click / `window.open` popups, downloads, `alert()`/`confirm()`/`prompt()`,
  `<input type=file>`, the right-click menu, ⌘P, `requestFullscreen`;
* `requestPointerLock` — CEF refuses it for this kind of browser, so the
  engine provides it: a page shim (`FRCefApp.cc`) plus cursor capture in the
  view (`FRChromiumView.mm`). Locked `mousemove`/`pointermove` are synthetic
  (`isTrusted` false);
* the external message pump under modal panels (the JS and file dialogs are
  answered on the next run-loop turn so the pump never nests; verify no
  input lag);
* `drawsBackground`: a windowed Chromium browser is always opaque, so the
  first frame is painted in the window's background colour rather than
  transparent;
* the placeholder page (`loadHTMLString:baseURL:`) is a `data:` URL that
  reports the base URL as the view's URL; it has an opaque origin, which the
  static relaunch placeholder does not mind.
