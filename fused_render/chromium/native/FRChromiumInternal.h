// Framework-private surface between the engine and the view.
#import "FRChromiumView.h"

#include "include/cef_browser.h"
#include "include/cef_request_context.h"

NS_ASSUME_NONNULL_BEGIN

@interface FRChromiumEngine ()
- (NSArray<NSString *> *)scriptMessageHandlerNames;
- (void)registerView:(FRChromiumView *)view;
- (void)unregisterView:(FRChromiumView *)view;
- (void)scheduleWorkAfterMilliseconds:(int64_t)delayMs;
/// Run CEF's message loop on this (main) thread until `done` answers YES or
/// `timeoutMs` passes, sleeping between runs until CEF schedules more work.
/// NO when it timed out, or refused because a pump run is already in
/// progress (never nested). The live-resize wait (FRChromiumView.mm).
- (BOOL)pumpUntil:(BOOL (^)(void))done timeoutMilliseconds:(double)timeoutMs;
/// Inside a CefDoMessageLoopWork run right now.
@property(nonatomic, readonly) BOOL isPumping;
/// A browser CEF made its own window for (DevTools): closed at shutdown.
- (void)trackAuxiliaryBrowser:(CefRefPtr<CefBrowser>)browser;
- (void)forgetAuxiliaryBrowser:(CefRefPtr<CefBrowser>)browser;
/// The request context of the browser profile whose store is `profilePath`
/// (validProfilePath:), made on first use, with one more user counted;
/// nullptr for an invalid path, after shutdown, or when CEF refuses it.
/// Every acquire is matched by one release.
- (CefRefPtr<CefRequestContext>)acquireRequestContextForProfilePath:(NSString *)profilePath;
- (void)releaseRequestContextForProfilePath:(NSString *)profilePath;
@end

@interface FRChromiumView ()
- (BOOL)hasBrowser;
/// Let go of the profile's request context, once (its browser closed, the
/// view went without one, or the engine is shutting down).
- (void)releaseProfileContext;
/// Tear down the browser's own NSView: how a closing browser of a view in
/// no window is destroyed (DoClose queues it). Main thread, never inside a
/// CEF callback.
- (void)tearDownBrowserView;
@end

NS_ASSUME_NONNULL_END
