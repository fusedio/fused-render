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
`<base home>/chromium/profile/` for every host.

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
  Storage") did, and its name is compile-time in Chromium. For shell windows,
  which show only the local server (whose one cookie is the LAN pairing
  secret), file permissions guard the profile the way they guard the WKWebView
  store. Browser tabs (below) break that premise: their profiles hold the
  user's real sign-ins to arbitrary sites, and the mock key means an unsealed
  tab profile's cookies are protected by the folder's `0700` mode only; a
  profile with **Encrypt at rest** on is sealed with the bots' Keychain key
  whenever no tab of it is open (docs/BROWSER_TABS.md §3).

## Building the engine

Needs macOS, Xcode command line tools, cmake ≥ 3.21 (`brew install cmake`).

```
fused_render/chromium/native/build.sh arm64 [OUT_DIR]   # or x86_64
```

The script reads `cef_version` / `cef_sha1` from the manifest, fetches that
CEF binary distribution (`cef_binary_<ver>_macosarm64_minimal.tar.xz` from
cef-builds.spotifycdn.com; cached in `native/.cef-cache`, verified against the
sha1 every run; the CDN publishes only `.tar.xz` from CEF 156 on, 139 and
older were `.tar.bz2`), builds `FusedChromium.framework` and the helper with CMake,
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
the bundle otherwise. CEF 156 (the pinned version,
`156.0.35+gee5e2fa+chromium-156.0.8078.149`) targets 13.0 exactly, so the
framework and helper plists say `LSMinimumSystemVersion` 13.0 (CEF 139 was
12.0): macOS 12 cannot run this engine.

**Bumping CEF**: set `cef_version` and the CDN's sha1 for arm64 in
`manifest.json`, build once locally to see it compile, release the app. CEF
tracks Chromium's four-week cycle; security patches are ours to roll. Diff
the `include/` headers of the old and new distribution for every class the
framework uses, and read the doc comments too: a behaviour change (who gets
called, what a return value means) compiles fine. Every handler method is
marked `override`, so a changed signature fails the build; keep it that way.

The 139 → 156 bump changed the build, not the API the framework uses: C++20
instead of C++17 (`CMAKE_CXX_STANDARD 20`); CEF's CMake now applies its
compiler flags per language, to C and C++ only, so `CMakeLists.txt` applies
them to Objective-C++ itself (`FR_OBJCXX_CEF_FLAGS`, otherwise the `.mm`
files would build without `-fno-rtti`, `-fno-exceptions` and CEF's
warnings); the minimum macOS is 13.0; the framework's `Libraries/` carries
`libvulkan` instead of `libEGL`/`libGLESv2` (signing walks every `*.dylib`,
so nothing changed there). No handler signature the framework overrides
changed. New permission types (`LOCAL_NETWORK`, `LOOPBACK_NETWORK`: the
Local Network Access prompt) reach the delegate as `local_network` /
`loopback_network`.

## Web tab views (native browser tabs)

Besides the shell view that shows the app's own pages, the framework makes a
second kind of view for arbitrary web content:
`-[FRChromiumView initWithFrame:engine:profilePath:downloadsPath:]`. The
contract is in `FRChromiumView.h`; the rules:

* **Profiles are request contexts.** Each profile is a folder directly under
  the engine's `root_cache_path` (`rootCachePath`; not `Default`, the shell's
  own). The engine keeps one `CefRequestContext` per profile path
  (`CefRequestContext::CreateContext`, `cache_path` = the folder, session
  cookies persisted), shared by every tab view of that profile, and drops it
  when the last of those views has closed its browser or been released
  (`isProfileInUse:` says when). CEF then closes the profile's files (about
  0.3 s in a windowless spike), so the folder can be sealed. A tab view never
  uses the global context: with its profile gone it refuses to create a
  browser rather than fall back.
* **Asynchronous creation only.** The browser is created on `about:blank`
  (`CefBrowserHost::CreateBrowser`, never `CreateBrowserSync`); the first URL
  loads once the user-agent override is in place, so KVO sees `about:blank`
  first. The Python host (`browser_tabs/host_logic.py` `TabCore`) therefore
  holds a tab's `callDevToolsMethod:` calls until the view's `URL` is no
  longer empty or `about:blank`, at most 4 s (unverified on a Mac: it assumes
  `URL` changes only once the first URL commits).
* **No shims.** The browser carries `fused.webTab` in its `extra_info`; the
  renderer (`FRCefApp::OnContextCreated`) installs no
  `window.webkit.messageHandlers`, pointer-lock or resize shim for it, and the
  browser process drops any script, pointer-lock or resize message from it.
* **Tab rules** (process-wide, `FRTabPolicy.cc`): requests to a loopback host
  (127.0.0.0/8, 0.0.0.0/8, `localhost`, `*.localhost`, `[::1]`, `[::]`,
  IPv4-mapped loopback; CEF's URL parser canonicalises `0x7f.1`,
  `2130706433` and the like first) on `tabBlockedLoopbackPort` (the app
  server's port; 0 blocks nothing), and any URL whose scheme is in
  `tabBlockedSchemes` (default `file`; add the app's deep-link scheme), are
  refused. The profile's `CefRequestContextHandler` cancels them in
  `OnBeforeResourceLoad` (navigations, subresources, fetch, workers),
  rewrites a redirect to one into `about:blank`, `OnBeforeBrowse` cancels
  such navigations, and `OnProtocolExecution` never hands a scheme to the OS.
  The block matches **literal loopback forms only**: a public DNS name that
  resolves to loopback (`localtest.me`, DNS rebinding) is not refused here,
  nor are the machine's LAN addresses, and whether WebSocket handshakes go
  through the resource handler is unverified. What refuses a rebound name is
  the server (D1698): while the `browser_tabs_enabled` flag is on and the tab
  host is usable, `server/loopback_guard.py` answers 403 to every HTTP request
  whose `Host` is not `127.0.0.1:<port>`, `localhost:<port>` or
  `[::1]:<port>`, and closes such a WebSocket handshake (the name a tab used
  travels in `Host`); off otherwise, so forwarded names keep working.
  `browser_tabs.page.normalize_url` also refuses, for the API and agents, a
  loopback or unspecified host on the app's port in any spelling and a name
  that resolves to one (bounded lookup; a courtesy, since a name can resolve
  differently by the time the page loads); other ports and LAN ranges stay
  open. The LAN listener keeps its own Host allow-list. Not covered by
  either: the app's other loopback listeners (the canvas embed proxy).
* **A clean user agent.** Shell views keep the `FusedRender/<version>`
  marker. A tab's first step, once `about:blank` has loaded, is
  `Emulation.setUserAgentOverride`: either `tabUserAgentOverrideJSON`, or the
  page's own `navigator.userAgent` with the marker removed plus a
  `userAgentMetadata` built natively (Chromium's GREASE brand algorithm, the
  `CHROME_VERSION_*` of the linked CEF, platform `macOS`, the OS version,
  `arm`/`x86`, form factor `Desktop`). The metadata is required: an override
  without it turns client hints off. It is built natively because
  `navigator.userAgentData` is null on `about:blank` (not a secure context).
  The override is re-sent after the DevTools agent detaches. If the step
  fails or takes over 3 s, the tab loads with the default user agent.
* **Popups go to the delegate as a URL**
  (`chromiumView:didRequestPopupWithURL:userGesture:`, on a later main-queue
  turn): `window.open`, `target=_blank`, ⌘-click and the menu's "Open Link in
  New Tab". The native popup is cancelled, so `window.open` answers null and
  the new tab has no `window.opener` — OAuth-style popups that post back to
  their opener do not work. The app opens a tab only for a popup with a user
  gesture (a script's own `window.open` is dropped), and that tab is the
  user's, never the agent's that drives the source (D1701).
* **Downloads** go to `downloadsPath` (created when needed) without a save
  panel, named `name.ext`, `name (1).ext` … with in-flight names reserved,
  unless the delegate implements
  `chromiumView:destinationForDownloadWithSuggestedFilename:URL:`.
* **Permission prompts** still go to the delegate (`allowPermission:`).
* **Closing.** CEF's standard close sends `performClose:` to the top-level
  window, which a tab does not own (the hidden host window, or a shell
  window). A tab's `DoClose` returns true and removes CEF's own child view
  instead, which destroys the browser (`OnBeforeClose` follows). The page's
  `window.close()` asks the delegate (`chromiumViewDidRequestClose:`) first.
* **Reparenting.** A tab view moves between windows (the hidden host window
  and a shell window) without closing its browser: moving it touches only
  the view tree. On the way out the view ends a pointer lock, gives up first
  responder if it held it and calls `SetFocus(false)`; on the way in it lays
  out CEF's view and does not take focus (`focusWebContent` does). Shell
  views also re-sync occlusion; tabs do not. This is **unproven**: no
  windowed CEF view has been moved between windows yet. Close tab views, or
  move them out, before closing the window they sit in.

### DevTools events

`chromiumView:didReceiveDevToolsEvent:paramsJSON:` delivers every protocol
event of the view's page (`OnDevToolsEvent`) once its agent is attached (the
first `callDevToolsMethod:`) and the domain is enabled. Only when the delegate
implements the method is the event copied; it is delivered on a later
main-queue turn, in order with the results of `callDevToolsMethod:`, and
nothing in CEF's callback waits for the delegate.
`chromiumViewDevToolsAgentDidDetach:` reports `OnDevToolsAgentDetached`:
pending calls fail with `devtools agent detached`. The Python host turns it
into the protocol's own `Inspector.detached` event; the transport
(`browser_tabs/transport.py`) then stops its waits and, before its next call,
enables again every domain it had on. Which events cause a detach on CEF 156
is unverified.

### Known gaps, kept on purpose

* `no_sandbox` and `--use-mock-keychain` stay as they are for tabs too (see
  above). CEF 156 adds `CefSettings.keychain_service_name` /
  `keychain_account_name`, which could replace the mock keychain with an
  app-owned item; not adopted.
* Local Network Access is enforced in Chromium 156: a public page reaching a
  private or loopback address triggers a `local_network` /
  `loopback_network` prompt. In shell windows this can hit a fused.io iframe
  that fetches the local server; the delegate's answer decides.
* Hidden tabs keep rendering: the engine runs with
  `disable-backgrounding-occluded-windows`, and `WasHidden` is
  windowless-only.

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

* anything on CEF 156: the bump, web tab views, request contexts, DevTools
  events and reparenting were written and syntax-checked on Linux against
  the 156 mac headers, and the tab rules and user-agent step were run in a
  windowless Linux CEF 156 spike (blocked port never reached; the override
  applied with identical client hints). Nothing has been compiled or run on
  a Mac: windowed tab views, the tab close path, reparenting, focus,
  downloads and popups are untested, and so are the first-URL hold, the
  server's Host guard against a real tab's requests and the quit-time seal
  of encrypted profiles after `shutdown` (docs/BROWSER_TABS.md section 10);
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
