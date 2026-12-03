// Framework-private surface between the engine and the view.
#import "FRChromiumView.h"

#include "include/cef_browser.h"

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
@end

@interface FRChromiumView ()
- (BOOL)hasBrowser;
@end

NS_ASSUME_NONNULL_END
