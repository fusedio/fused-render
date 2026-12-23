# The Chromium engine for macOS app windows

The desktop app's windows are drawn by Chromium (the Chromium Embedded
Framework, CEF) by default: the `chromium_windows_enabled` preference is on unless turned off (no row since D1801: Preferences → Experimental flags → **Browser** forces it on; off, the stored value is honoured), and the DMG ships the engine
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
downloaded, pinned or published separately; the engine's version is the app's.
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
* The helpers run in Chromium's macOS sandbox (seatbelt). Each helper enters
  it itself before loading the framework (`FRHelperMain.mm`,
  `CefScopedSandboxContext` → the framework's `Libraries/libcef_sandbox.dylib`,
  CEF's own recipe in `include/wrapper/cef_library_loader.h`); nothing is
  linked into the main process. A sandboxed helper may read only the main
  bundle, so the engine must sit inside it: the shipped app's does
  (`Contents/Frameworks/FusedChromium`). A host whose main bundle does not
  contain the engine (a dev checkout's python) runs the helpers unsandboxed;
  `FR_NO_SANDBOX=1` forces that. The engine reports the outcome
  (`sandboxed`, `sandboxNote`) and `chromium.mac` logs it once at start:
  `chromium engine started: CEF … ; sandbox on` or `sandbox OFF (<why>)`
  (D1761). To run a dev engine sandboxed, put it inside an `.app` the host
  python belongs to (`<X>.app/Contents/MacOS/python` with the engine at
  `<X>.app/Contents/Frameworks/FusedChromium`).
  Keep a dev engine (unsandboxed) out of `~/Desktop`, `~/Documents` and
  `~/Downloads`: with CEF 158 an engine there made macOS ask for Desktop
  folder access as its helpers started (a system dialog; the page never
  loaded while it waited). CEF 139 did not ask; the same engine under
  `/private/tmp` ran clean (2026-12-22). Treat every newer CEF the same:
  `~/Library/Caches/fused-render-dev/` is a good home for dev engines.
* The engine needs the manifest's `min_macos` (CEF's deployment target:
  12.0 for CEF 150). The app's own floor stays lower (Info.plist 11.0,
  D1325): on an older Mac `chromium.status()` is `unsupported` ("needs
  macOS 12.0"), the framework is never loaded, every window is WebKit and so
  there are no browser tabs (D1761).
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

Re-checked on CEF 158 and again on CEF 150 with codecs (2026-12-22,
off-screen harness, helpers sandboxed):
the browser-tab scenario sets (chat drive, bind, tools, highlight, one tab,
person, redirect, see, chips) pass as on 139; so do cookies per profile,
downloads, popups, page dialogs, the DevTools calls the chat's tools batch
(`DOM.getDocument` pierce, `DOM.getNodeForLocation`, `DOM.resolveNode`),
VP9/Opus WebM and a `getUserMedia` request reaching the permission handler.
On CEF 150 with codecs also: `canPlayType` and `MediaSource.isTypeSupported`
say yes for H.264/AAC and HEVC; a local H.264 High + AAC mp4, an AAC audio
file, a fragmented H.264 mp4 through MSE and an HEVC mp4 play (time advances,
frames decode); a public https page's H.264 mp4 plays (muted).

## Building the engine

Needs macOS, Xcode command line tools, cmake ≥ 3.21 (`brew install cmake`).

```
fused_render/chromium/native/build.sh arm64 [OUT_DIR]   # or x86_64
```

The script asks `native/cef_source.py` which CEF binary distribution
(`cef_binary_<ver>_macosarm64_minimal.tar.bz2`) the manifest pins for the
arch: `cef_download.<arch>` = an https URL + SHA-256, else the official
cef-builds.spotifycdn.com tarball of `cef_version` checked by
`cef_sha1.<arch>`. It fetches it (cached in `native/.cef-cache`, or
`FUSED_RENDER_CEF_CACHE`; a named download's entry is keyed by its digest
too), refuses a file whose checksum differs (every run, cache included),
builds `FusedChromium.framework` and the helper with CMake,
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
the bundle otherwise (CEF 150 is 12.0; its headers need C++20).

**Which CEF (D1761).** Today the manifest pins a third-party build of CEF
150.0.25 (Chromium 150.0.7871.290) from github.com/KodeinKoders/BoCEFwPC,
built from source with `proprietary_codecs=true ffmpeg_branding="Chrome"`
(its published `args.gn`; the rest is CEF's own defaults), so H.264, AAC
and HEVC play (mp4, Instagram reels); the official builds leave those
decoders out. It is pinned by the SHA-256 the release publishes and we
verified, and it is an interim step until we build CEF ourselves. Shipping
those decoders carries patent-licence duties (H.264/HEVC, AAC) the owner
decides on. Back to the official build: drop `cef_download.arm64` and set
`cef_sha1.arm64` (codecs then stop playing).

**Bumping CEF**: set `cef_version` and either `cef_download.<arch>` (url +
sha256) or the CDN's sha1 in `cef_sha1.<arch>` in `manifest.json` (and `min_macos` plus both plists' LSMinimumSystemVersion if
CEF's deployment target moved: a test keeps them equal), build once locally
to see it compile, run the off-screen native harness, release the app. CEF
tracks Chromium's four-week cycle; security patches are ours to roll.

## Status of this implementation

The Python, API and frontend halves are unit-tested on every OS (the delegate
is tested against stub `objc`/`AppKit` modules). The native framework compiles
and runs: the owner ran it on an Apple silicon Mac (2026-10-20/21), navigating canvases, Preferences and app
windows. Three things the first run fixed, all in `FRChromiumEngine.mm`:

* `main_bundle_path` is what every helper gets as `--main-bundle-path`;
  Chromium's `AmIBundled()` and the base bundle ID (the Mach rendezvous port
  every child looks up at start) both derive from it. A non-`.app` host
  (`python -m fused_render.app`) borrows the nearest `.app` the engine sits
  in, else the helper app, as that bundle;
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
