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
/// attached to a browser) to host the popup, or nil for no popup.
- (nullable FRChromiumView *)chromiumView:(FRChromiumView *)view
               createViewForPopupWithURL:(nullable NSURL *)url;
/// The absolute path to save a download at, or nil to cancel it.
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
/// "midi", "other". YES grants.
- (BOOL)chromiumView:(FRChromiumView *)view
     allowPermission:(NSString *)kind
           forOrigin:(nullable NSURL *)origin;
/// The same question, answered LATER (D1750): the delegate may ask the
/// reader and the system first, then calls `completion` once, on the main
/// thread (YES grants every kind). Preferred over `allowPermission:` when
/// the delegate answers it. `kinds`: one request's kinds together —
/// getUserMedia({video, audio}) is ["microphone", "camera"]. A screen share
/// is not asked here: `pickScreenSourceForOrigin:` (D1785).
- (void)chromiumView:(FRChromiumView *)view
    requestPermissions:(NSArray<NSString *> *)kinds
             forOrigin:(nullable NSURL *)origin
            completion:(void (^)(BOOL allowed))completion;
/// A page's getDisplayMedia (D1785 / SPEC BT-30): ask the reader and let
/// them choose what to share, then call `completion` once, on the main
/// thread, with the chosen desktop source as Chromium names it
/// ("screen:<display id>:0", "window:<window id>:0") — or nil and the
/// DOMException name the page gets (nil: "NotAllowedError"). A delegate
/// without it: the page's whole first display, if `allowPermission:` grants
/// "camera" (what an older engine did), else refused.
- (void)chromiumView:(FRChromiumView *)view
    pickScreenSourceForOrigin:(nullable NSURL *)origin
                   completion:(void (^)(NSString *_Nullable source,
                                        NSString *_Nullable error))completion;
/// A share a page of this view opened went live (YES) or ended (NO): the
/// last live one stopped, its document went away, or every capture of the
/// view ended.
- (void)chromiumView:(FRChromiumView *)view screenSharingDidChange:(BOOL)sharing;
/// What the view's pages may capture changed, as the engine tracks it
/// (CefDisplayHandler::OnMediaAccessChange): `video` is a camera or a screen
/// share, `audio` a microphone. The tab's in-use marks (D1788).
- (void)chromiumView:(FRChromiumView *)view mediaAccessDidChangeVideo:(BOOL)video audio:(BOOL)audio;
/// A camera track a page of this view got from getUserMedia is live (YES),
/// or the last one ended: tells the camera from a share while both are video
/// to the engine (D1788).
- (void)chromiumView:(FRChromiumView *)view cameraTracksDidChange:(BOOL)live;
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
@end

/// The one engine per process. CEF initialises once and cannot restart.
@interface FRChromiumEngine : NSObject
/// Start CEF from the unpacked engine directory (holding `Chromium Embedded
/// Framework.framework` and the `Fused Render Helper*.app` bundles). Returns
/// nil on failure; `+lastError` says why. `cachePath` is the profile dir
/// (one for every view). `product` is the app's user-agent marker
/// ("FusedRender/1.2.3"); the engine keeps a `Chrome/<major>` token in
/// front of it, since CEF's product setting replaces Chromium's own —
/// unless `product` already starts with "Chrome/" (`+chromeMajorVersion`).
/// `handlerNames` are the
/// `window.webkit.messageHandlers.<name>` shims every page gets.
+ (nullable instancetype)startWithEngineDirectory:(NSString *)engineDir
                                        cachePath:(NSString *)cachePath
                                 userAgentProduct:(NSString *)product
                        scriptMessageHandlerNames:(NSArray<NSString *> *)handlerNames;
+ (nullable instancetype)shared;
+ (nullable NSString *)lastError;
/// The engine's Chromium major version (D1751). Answering it also says a
/// `product` that starts with "Chrome/" is used as the whole product (the
/// caller picked the Chrome token), not prefixed with this version again.
+ (int)chromeMajorVersion;
@property(nonatomic, readonly) NSString *cefVersion;
/// Whether the helpers run in Chromium's macOS sandbox, and why not when
/// they do not (FR_NO_SANDBOX=1, or the engine sits outside the host's
/// .app: a dev checkout). D1761.
@property(nonatomic, readonly) BOOL sandboxed;
@property(nonatomic, readonly, nullable) NSString *sandboxNote;
@property(nonatomic, readonly) NSUInteger browserCount;
/// The `cachePath` the engine started with: every browser profile's store
/// is a direct child of it.
@property(nonatomic, readonly) NSString *rootCachePath;
/// Browser profiles (D1741 / SPEC BT-15): each profile's cookies and site
/// data live in a store folder of its own, a CefRequestContext the engine
/// keeps while any view uses it. `path` spelt under `rootCachePath` when it
/// may be such a store — absolute, a DIRECT child of the root (symlinks
/// resolved), not `Default` (the global context's own) and not dot-prefixed
/// — else nil.
- (nullable NSString *)validProfilePath:(nullable NSString *)path;
/// YES while some view (or a browser of one still closing) holds the
/// store's request context. Once NO (and a short grace for Chromium to close
/// its files) the folder may be deleted.
- (BOOL)isProfileInUse:(nullable NSString *)profilePath;
/// Close every browser and shut CEF down. After this nothing works; call
/// at quit only.
- (void)shutdown;
@end

/// The view. Create it, put it in a window, then `loadRequest:` (that
/// creates the browser). KVO-compliant `URL` and `title`.
@interface FRChromiumView : NSView
- (instancetype)initWithFrame:(NSRect)frame engine:(FRChromiumEngine *)engine;
/// A view whose browser keeps its cookies and site data in the store at
/// `profilePath` (`-[FRChromiumEngine validProfilePath:]`), shared with every
/// other view of that store and with the popups its pages open. nil or ""
/// = the global store, exactly `initWithFrame:engine:`. nil when the path is
/// not a valid store or its request context cannot be made: a profile's
/// view never falls back to the global store (D1741 / SPEC BT-15).
- (nullable instancetype)initWithFrame:(NSRect)frame
                                engine:(FRChromiumEngine *)engine
                           profilePath:(nullable NSString *)profilePath;
/// The store this view was made for; nil = the global store.
@property(nonatomic, readonly, nullable) NSString *profilePath;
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
/// One step of Chrome's own page zoom (⌘+ / ⌘−: 110 %, 125 %, … / 90 %, 80 %, …).
/// Chromium keeps the level per site, as Chrome does. No-op before the browser
/// is up, or at either end of the range.
- (void)zoomIn;
- (void)zoomOut;
- (void)showDevTools;
/// Close the browser and its renderer. The view is dead afterwards.
- (void)closeBrowser;
@end

NS_ASSUME_NONNULL_END
