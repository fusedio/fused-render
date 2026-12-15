// FusedChromium.framework — the Chromium Embedded Framework wrapped as one
// NSView whose surface mirrors the WKWebView selectors fused-render's window
// layer (mac_window.py) uses, plus one delegate protocol asking the same
// questions WebKit's navigation / UI / download delegates ask.
//
// Loaded from Python (PyObjC, chromium/mac.py) out of the on-demand engine
// directory; the Python side answers the delegate. Nothing here knows about
// fused-render's URLs or policy — that stays in window_policy.py.
//
// Threading: everything is main-thread. CEF runs with an external message
// pump that FRChromiumEngine drives from the main run loop.
//
// Two kinds of view. A shell view (`initWithFrame:engine:`) shows the app's
// own pages: the global request context, the script-message shims, the
// delegate's navigation policy. A web tab view
// (`initWithFrame:engine:profilePath:downloadsPath:`) shows arbitrary web
// content in a profile of its own: its own request context, no shims, no
// script messages, no request to the app's server or the app's schemes,
// popups handed to the delegate as URLs, downloads saved without a panel.

#import <Cocoa/Cocoa.h>

NS_ASSUME_NONNULL_BEGIN

@class FRChromiumView;

/// What to do with a navigation (values match chromium/mac.py).
typedef NS_ENUM(NSInteger, FRNavigationPolicy) {
  FRNavigationPolicyAllow = 0,
  FRNavigationPolicyCancel = 1,
  FRNavigationPolicyDownload = 2,
};

/// One navigation Chromium is about to perform — the WKNavigationAction fields
/// window_policy.navigation_action() reads.
@interface FRNavigationAction : NSObject
@property(nonatomic, readonly, nullable) NSURL *URL;
@property(nonatomic, readonly) BOOL isMainFrame;
/// NO for a navigation aimed at no frame of this page (target=_blank style).
@property(nonatomic, readonly) BOOL hasTargetFrame;
@property(nonatomic, readonly) BOOL isUserGesture;
/// YES when the navigation carries a download disposition.
@property(nonatomic, readonly) BOOL isDownload;
/// NSEvent modifier flags of the click that started it (0 when unknown).
@property(nonatomic, readonly) NSUInteger modifierFlags;
/// 0 left, 1 right, 2 middle (as WKNavigationAction.buttonNumber).
@property(nonatomic, readonly) NSInteger buttonNumber;
@end

@protocol FRChromiumViewDelegate <NSObject>
@optional
- (FRNavigationPolicy)chromiumView:(FRChromiumView *)view
    decidePolicyForNavigationAction:(FRNavigationAction *)action;
- (FRNavigationPolicy)chromiumView:(FRChromiumView *)view
    decidePolicyForResponseWithMIMEType:(nullable NSString *)mimeType
                            isMainFrame:(BOOL)isMainFrame
                                canShow:(BOOL)canShow
                     contentDisposition:(nullable NSString *)disposition;
/// `window.open` / target=_blank: return a fresh FRChromiumView (not yet
/// attached to a browser) to host the popup, or nil for no popup. Shell
/// views only: a web tab view never asks (see
/// chromiumView:didRequestPopupWithURL:userGesture:), and a web tab view
/// returned here is refused (a popup lives in its opener's request context).
- (nullable FRChromiumView *)chromiumView:(FRChromiumView *)view
               createViewForPopupWithURL:(nullable NSURL *)url;
/// Web tab views: the page asked for a new window (`window.open`,
/// target=_blank, ⌘-click, the menu's Open Link). The native popup is
/// cancelled — `window.open` returns null to the page and the new page has
/// no `window.opener` — and `url` is handed over to open as a new tab in
/// the same profile, or to drop. `userGesture` is NO for a script's own
/// popup (what a popup blocker refuses). Never called for a URL the tab may
/// not load (FRChromiumEngine's tab rules). Called on a later main-queue
/// turn, never inside a CEF callback.
- (void)chromiumView:(FRChromiumView *)view
    didRequestPopupWithURL:(NSURL *)url
               userGesture:(BOOL)userGesture;
/// The absolute path to save a download at, or nil to cancel it. A web tab
/// view without this method saves into its downloads folder by itself
/// (Chrome's `name (1).ext` on a clash); with it, the answer wins.
- (nullable NSString *)chromiumView:(FRChromiumView *)view
    destinationForDownloadWithSuggestedFilename:(NSString *)filename
                                            URL:(nullable NSURL *)url;
- (void)chromiumView:(FRChromiumView *)view downloadDidFinish:(NSString *)path;
- (void)chromiumView:(FRChromiumView *)view
     downloadDidFail:(NSString *)path
               error:(NSString *)message;
- (void)chromiumView:(FRChromiumView *)view runJavaScriptAlert:(NSString *)message;
- (BOOL)chromiumView:(FRChromiumView *)view runJavaScriptConfirm:(NSString *)message;
- (nullable NSString *)chromiumView:(FRChromiumView *)view
                runJavaScriptPrompt:(NSString *)message
                        defaultText:(nullable NSString *)defaultText;
/// `<input type=file>`: absolute paths, or nil for cancel.
- (nullable NSArray<NSString *> *)chromiumView:(FRChromiumView *)view
                 runOpenPanelAllowingMultiple:(BOOL)multiple
                                  directories:(BOOL)directories;
/// kind: "camera", "microphone", "geolocation", "notifications", "clipboard",
/// "midi", "multiple_downloads", "local_network" / "loopback_network"
/// (Chromium's Local Network Access prompt: a page reaching a private or
/// loopback address), "other". YES grants. Asked for web tab views too.
- (BOOL)chromiumView:(FRChromiumView *)view
     allowPermission:(NSString *)kind
           forOrigin:(nullable NSURL *)origin;
/// The right-click menu, one item at a time, under WebKit's identifiers
/// (WKMenuItemIdentifierOpenLinkInNewWindow, …Copy, …Reload, …). Return
/// the title to show, or nil to drop the item.
- (nullable NSString *)chromiumView:(FRChromiumView *)view
            titleForContextMenuItem:(NSString *)identifier
                            linkURL:(nullable NSURL *)linkURL
                           imageURL:(nullable NSURL *)imageURL
                           mediaURL:(nullable NSURL *)mediaURL
                      proposedTitle:(NSString *)title;
/// `window.webkit.messageHandlers.<name>.postMessage(body)` from the page's
/// MAIN frame. `body` is the JSON-decoded value (NSString/NSNumber/…).
/// Never for a web tab view: its pages have no shims, and anything that
/// arrives from one anyway is dropped before the delegate.
- (void)chromiumView:(FRChromiumView *)view
    didReceiveScriptMessage:(NSString *)name
                       body:(nullable id)body;
/// The page called `window.close()`.
- (void)chromiumViewDidRequestClose:(FRChromiumView *)view;
/// The renderer process died; the view shows nothing until reloaded.
- (void)chromiumViewRenderProcessDidTerminate:(FRChromiumView *)view;
- (void)chromiumView:(FRChromiumView *)view
    didFailNavigationWithCode:(NSInteger)code
                          URL:(nullable NSURL *)url
                  description:(NSString *)description;
/// `requestFullscreen()` entered (YES) or left (NO).
- (void)chromiumView:(FRChromiumView *)view fullscreenDidChange:(BOOL)fullscreen;
/// One DevTools protocol event of this view's page (`Page.frameNavigated`,
/// `Page.javascriptDialogOpening`, `Page.loadEventFired`, …): `method` and
/// its params object as JSON text ("{}" when it has none). Events flow once
/// the page's DevTools agent is attached (the first callDevToolsMethod:
/// attaches it) and only for the domains a call enabled (`Page.enable`, …).
/// Each event is copied and delivered on a later turn of the main queue, in
/// the order CEF reported it and interleaved in order with the results of
/// callDevToolsMethod:; only while the delegate implements this method.
/// Events can be frequent: keep the handler short (queue and return).
- (void)chromiumView:(FRChromiumView *)view
    didReceiveDevToolsEvent:(NSString *)method
                 paramsJSON:(NSString *)paramsJSON;
/// The page's DevTools agent detached (CEF's OnDevToolsAgentDetached; which
/// events cause it — a renderer crash, some cross-process navigations, the
/// browser closing — is not verified). Every callDevToolsMethod: still
/// waiting was answered with (nil, "devtools agent detached"). Treat every
/// domain a call enabled as off: enable them again before relying on
/// events. The next call re-attaches.
- (void)chromiumViewDevToolsAgentDidDetach:(FRChromiumView *)view;
@end

/// The one engine per process. CEF initialises once and cannot restart.
@interface FRChromiumEngine : NSObject
/// Start CEF from the unpacked engine directory (holding `Chromium Embedded
/// Framework.framework` and the `Fused Render Helper*.app` bundles). Returns
/// nil on failure; `+lastError` says why. `cachePath` is the profile dir
/// (one for every view). `product` is the app's user-agent marker
/// ("FusedRender/1.2.3"); the engine keeps a `Chrome/<major>` token in
/// front of it, since CEF's product setting replaces Chromium's own.
/// `handlerNames` are the
/// `window.webkit.messageHandlers.<name>` shims every page gets.
+ (nullable instancetype)startWithEngineDirectory:(NSString *)engineDir
                                        cachePath:(NSString *)cachePath
                                 userAgentProduct:(NSString *)product
                        scriptMessageHandlerNames:(NSArray<NSString *> *)handlerNames;
+ (nullable instancetype)shared;
+ (nullable NSString *)lastError;
@property(nonatomic, readonly) NSString *cefVersion;
@property(nonatomic, readonly) NSUInteger browserCount;
/// The `root_cache_path` the engine started with (the `cachePath` given to
/// start…, standardised). Every web tab profile folder is a direct child.
@property(nonatomic, readonly) NSString *rootCachePath;

// ---- rules for web tab views (process-wide; set before the first tab) ----

/// The app server's port. A web tab may not request a loopback host
/// (127.0.0.0/8, 0.0.0.0, localhost, *.localhost, [::1], [::], IPv4-mapped
/// loopback) on this port: navigations are cancelled, subresource, fetch,
/// worker and redirect requests fail. 0 (the default) blocks nothing, so set
/// it before the first tab opens. Not covered: a public DNS name that
/// resolves to 127.0.0.1 (DNS rebinding), and the machine's LAN addresses;
/// the server's own Host / Origin / custom-header checks still apply.
@property(nonatomic) NSInteger tabBlockedLoopbackPort;
/// URL schemes a web tab may not load or request at all, compared without
/// case. Default @[@"file"]; add the app's deep-link scheme.
@property(nonatomic, copy) NSArray<NSString *> *tabBlockedSchemes;
/// The params of `Emulation.setUserAgentOverride` every new web tab applies
/// before its first navigation (JSON text). nil (the default): the engine
/// derives them per tab — the page's own user agent without the app's
/// marker (`userAgentProduct`), plus a `userAgentMetadata` built natively
/// to match the values Chromium itself sends (brands with Chromium's GREASE
/// entry, full versions, platform, architecture), so the user agent and its
/// client hints agree. Shell views keep the marker. Invalid JSON, or a call
/// that fails, leaves the tab on the default user agent (marker included).
@property(nonatomic, copy, nullable) NSString *tabUserAgentOverrideJSON;

/// YES while the request context of the web tab profile at `profilePath`
/// is held: some web tab view made for it is alive and its browser has not
/// closed. Once NO the engine has let the context go; CEF releases the
/// folder's files shortly after (about 0.3 s in a windowless spike), so a
/// caller that seals the folder still waits for the files themselves.
- (BOOL)isProfileInUse:(NSString *)profilePath;
/// Close every browser and shut CEF down. After this nothing works; call
/// at quit only.
- (void)shutdown;
@end

/// The view. Create it, put it in a window, then `loadRequest:` (that
/// creates the browser). KVO-compliant `URL` and `title`.
@interface FRChromiumView : NSView
/// A shell view: the global request context and the engine's shims.
- (instancetype)initWithFrame:(NSRect)frame engine:(FRChromiumEngine *)engine;
/// A web tab view in the profile whose CEF cache folder is `profilePath`,
/// which must be a direct child of the engine's `rootCachePath` (not
/// "Default", the shell's own profile); nil otherwise. Views of one
/// `profilePath` share one request context (cookies, storage), created on
/// first use and let go when the last of them has closed its browser or
/// been released (`-[FRChromiumEngine isProfileInUse:]`). Downloads land in
/// `downloadsPath` (created when needed) unless the delegate picks a path.
/// The browser is created on `about:blank`; the first URL loads once the
/// user-agent override is in place (tabUserAgentOverrideJSON), so KVO sees
/// `about:blank` first. Neither of these views ever creates its browser
/// synchronously. Keep it alive in a hidden window while it is not shown;
/// moving it between windows keeps the browser (see the reparenting note in
/// FRChromiumView.mm).
- (nullable instancetype)initWithFrame:(NSRect)frame
                                engine:(FRChromiumEngine *)engine
                           profilePath:(NSString *)profilePath
                         downloadsPath:(NSString *)downloadsPath;
/// YES for a view made by the web tab initializer.
@property(nonatomic, readonly) BOOL isWebTab;
/// The web tab's profile folder and downloads folder; nil for a shell view.
@property(nonatomic, readonly, nullable) NSString *profilePath;
@property(nonatomic, readonly, nullable) NSString *downloadsPath;
@property(nonatomic, weak, nullable) id<FRChromiumViewDelegate> delegate;
@property(nonatomic, readonly, nullable) NSURL *URL;
@property(nonatomic, readonly, copy) NSString *title;
@property(nonatomic, readonly) BOOL isLoading;
@property(nonatomic, readonly) BOOL canGoBack;
@property(nonatomic, readonly) BOOL canGoForward;
/// NO = transparent until the page paints (the window background shows).
@property(nonatomic) BOOL drawsBackground;
/// Accepted for WKWebView parity; Chromium handles swipe navigation itself.
@property(nonatomic) BOOL allowsBackForwardNavigationGestures;
- (void)loadRequest:(NSURLRequest *)request;
/// Show `html` while reporting `baseURL` as the view's URL (a placeholder
/// page until the real one is loaded).
- (void)loadHTMLString:(NSString *)html baseURL:(nullable NSURL *)baseURL;
- (void)reload;
- (void)goBack;
- (void)goForward;
- (void)stopLoading;
/// Runs `script` in the main frame. CEF cannot return a value: the handler,
/// if any, is called with (nil, nil) once the script was dispatched.
- (void)evaluateJavaScript:(NSString *)script
         completionHandler:(nullable void (^)(id _Nullable, NSError *_Nullable))handler;
/// Calls one DevTools protocol method on this view's page (`Runtime.evaluate`,
/// `Page.captureScreenshot`, …): what `evaluateJavaScript:` cannot do, a value
/// back. `paramsJSON` is the method's params object as JSON text (nil or "{}"
/// for none). The handler runs once, on a later turn of the main queue
/// (never inside the call or a CEF callback), with the method's
/// result object as JSON text, or with nil and the reason (the protocol's
/// error object as JSON text, "no browser" before the browser exists or once
/// it is closing, "browser closed" for a call the close cut short). There is
/// no timeout: a method the page never answers waits until the browser
/// closes, so a caller with a deadline enforces it itself (the canvas layout
/// picture closes the view at its deadline).
- (void)callDevToolsMethod:(NSString *)method
                paramsJSON:(nullable NSString *)paramsJSON
         completionHandler:(void (^)(NSString *_Nullable resultJSON,
                                     NSString *_Nullable error))handler;
/// Chromium's print flow (system panel included) for the main frame.
- (void)printPage;
- (void)showDevTools;
/// Close the browser and its renderer. The view is dead afterwards. A web
/// tab view closes without touching the window it sits in (CEF's standard
/// close sends performClose: to the host window; a tab tears down its own
/// child view instead).
- (void)closeBrowser;
/// Give the page keyboard focus (makes Chromium's view first responder of
/// this view's window). A shell view does this itself when it lands in a
/// window; a web tab view never takes focus on its own when moved.
- (void)focusWebContent;
@end

NS_ASSUME_NONNULL_END
