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
/// The marker given to start… as `userAgentProduct` (web tabs strip it).
- (NSString *)userAgentProduct;
/// The request context of a web tab profile, created on first use; nullptr
/// for a path that is not a direct child of rootCachePath (or "Default"),
/// or after shutdown. Each acquire is matched by one release; the last
/// release drops the context.
- (CefRefPtr<CefRequestContext>)acquireRequestContextForProfilePath:(NSString *)profilePath;
- (void)releaseRequestContextForProfilePath:(NSString *)profilePath;
/// `profilePath` standardised when it is a valid web tab profile folder.
- (nullable NSString *)validProfilePath:(NSString *)profilePath;
@end

@interface FRChromiumView ()
- (BOOL)hasBrowser;
/// A web tab view lets go of its profile's request context (once; also
/// done when its browser closes or the view goes). The engine calls it on
/// every view before CefShutdown so no context outlives CEF.
- (void)releaseProfileContext;
@end

NS_ASSUME_NONNULL_END
