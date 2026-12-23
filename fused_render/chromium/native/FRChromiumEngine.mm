// FRChromiumEngine: start CEF once, pump its message loop from the main
// run loop, shut it down at quit.
#import "FRChromiumView.h"
#import "FRChromiumInternal.h"

#import <QuartzCore/QuartzCore.h>
#import <objc/message.h>
#import <objc/runtime.h>

#include <limits.h>
#include <stdlib.h>

#include <atomic>
#include <map>
#include <string>
#include <vector>

#include "include/cef_application_mac.h"
#include "include/cef_version.h"
#include "include/wrapper/cef_library_loader.h"

#include "FRCefApp.h"

static FRChromiumEngine *g_engine = nil;
static NSString *g_lastError = nil;
// pumpUntil:timeoutMilliseconds: is sleeping on the wake semaphore: only
// then does a schedule request signal it (outside a wait nothing drains it).
static std::atomic<bool> g_pumpWaiting{false};

// ---- NSApp as a CefAppProtocol ----------------------------------------------
//
// CEF requires the NSApplication to implement CefAppProtocol
// (isHandlingSendEvent / setHandlingSendEvent:) so it can tell when a nested
// run loop sits inside sendEvent:. The app's NSApplication already exists
// (PyObjC / rumps made it) and cannot be subclassed after the fact, so the
// two accessors and the protocol are added to its class at run time and
// sendEvent: is wrapped to maintain the flag — what a CefApplication
// subclass would have done.

static const void *kHandlingSendEventKey = &kHandlingSendEventKey;
static IMP g_originalSendEvent = nullptr;

static BOOL fr_isHandlingSendEvent(id self, SEL _cmd) {
  return [objc_getAssociatedObject(self, kHandlingSendEventKey) boolValue];
}

static void fr_setHandlingSendEvent(id self, SEL _cmd, BOOL value) {
  objc_setAssociatedObject(self, kHandlingSendEventKey, @(value),
                           OBJC_ASSOCIATION_RETAIN_NONATOMIC);
}

static void fr_sendEvent(id self, SEL _cmd, NSEvent *event) {
  BOOL was = fr_isHandlingSendEvent(self, nil);
  fr_setHandlingSendEvent(self, nil, YES);
  if (g_originalSendEvent) {
    ((void (*)(id, SEL, NSEvent *))g_originalSendEvent)(self, _cmd, event);
  }
  fr_setHandlingSendEvent(self, nil, was);
}

static BOOL FRPatchNSApplication(void) {
  Class cls = [NSApp class];
  if (cls == Nil) return NO;
  if ([NSApp conformsToProtocol:@protocol(CefAppProtocol)]) return YES;
  class_addMethod(cls, @selector(isHandlingSendEvent), (IMP)fr_isHandlingSendEvent, "c@:");
  class_addMethod(cls, @selector(setHandlingSendEvent:), (IMP)fr_setHandlingSendEvent, "v@:c");
  Method original = class_getInstanceMethod(cls, @selector(sendEvent:));
  if (original) {
    g_originalSendEvent = method_getImplementation(original);
    // class_addMethod gives this class its own slot when sendEvent: was
    // inherited; class_replaceMethod covers a class that already had one.
    if (!class_addMethod(cls, @selector(sendEvent:), (IMP)fr_sendEvent,
                         method_getTypeEncoding(original))) {
      class_replaceMethod(cls, @selector(sendEvent:), (IMP)fr_sendEvent,
                          method_getTypeEncoding(original));
    }
  }
  class_addProtocol(cls, @protocol(CefAppProtocol));
  return [NSApp conformsToProtocol:@protocol(CefAppProtocol)];
}

// ---- the engine ------------------------------------------------------------------

// One browser profile's request context and how many views hold it.
struct FRProfileContext {
  CefRefPtr<CefRequestContext> context;
  int users = 0;
};

// Maximum delay between pump runs while work is pending (cefclient's value).
static const int64_t kMaxTimerDelayMs = 1000 / 30;

@implementation FRChromiumEngine {
  CefRefPtr<fused::FRCefApp> _app;
  NSTimer *_pumpTimer;      // the one pending pump run, if any
  BOOL _pumpActive;         // inside CefDoMessageLoopWork (re-entrancy guard)
  BOOL _pumpReentrancyDetected;
  BOOL _shutDown;
  NSMutableArray<NSString *> *_handlerNames;
  NSString *_cefVersion;
  BOOL _sandboxed;           // helpers run in Chromium's macOS sandbox (D1761)
  NSString *_sandboxNote;    // why not, when not
  NSHashTable<FRChromiumView *> *_views;
  std::vector<CefRefPtr<CefBrowser>> _auxBrowsers;  // DevTools windows
  NSString *_rootCachePath;  // root_cache_path, exactly as CEF got it
  NSString *_rootRealPath;   // the same, symlinks resolved (validProfilePath:)
  // Browser profiles: store folder -> its request context and how many
  // views hold it (acquire/releaseRequestContextForProfilePath:).
  std::map<std::string, FRProfileContext> _profiles;
  // Signalled (from any thread) whenever CEF asks for a pump run: what
  // pumpUntil:timeoutMilliseconds: sleeps on between runs.
  dispatch_semaphore_t _wake;
}

+ (nullable instancetype)shared {
  return g_engine;
}

+ (nullable NSString *)lastError {
  return g_lastError;
}

- (NSString *)cefVersion {
  return _cefVersion;
}

- (BOOL)sandboxed {
  return _sandboxed;
}

- (nullable NSString *)sandboxNote {
  return _sandboxNote;
}

- (NSUInteger)browserCount {
  NSUInteger n = 0;
  for (FRChromiumView *view in _views) {
    if ([view hasBrowser]) n++;
  }
  return n + _auxBrowsers.size();
}

- (NSArray<NSString *> *)scriptMessageHandlerNames {
  return [_handlerNames copy];
}

- (NSString *)rootCachePath {
  return _rootCachePath;
}

// ---- browser profiles: one request context per store folder ----
//
// D1741 / SPEC BT-15. A browser profile's cookies and site data live in a
// CefRequestContext whose cache_path is a DIRECT child of root_cache_path
// (CEF refuses a path outside it and would run the context in memory). Every
// view of the profile — and every popup its pages open, which CEF puts in
// the opener's context — shares it; the engine holds it while any such view
// does and drops it when the last one lets go, after which Chromium closes
// the store's files and the folder may be deleted. The app's own windows
// stay on the global context (nullptr below). Browsers are never created
// synchronously on a fresh context (CreateBrowserSync right after
// CreateContext crashed the browser process in #3018's spike): the
// asynchronous CreateBrowser waits for the context itself.

/// `path` with every symlink resolved (realpath(3)); nil when it does not exist.
static NSString *_Nullable FRRealPath(NSString *path) {
  char buf[PATH_MAX];
  if (!realpath(path.fileSystemRepresentation, buf)) return nil;
  return [NSString stringWithUTF8String:buf];
}

- (nullable NSString *)validProfilePath:(nullable NSString *)path {
  if (![path isKindOfClass:[NSString class]] || !path.length || !path.isAbsolutePath) return nil;
  if (!_rootRealPath.length) return nil;
  NSString *p = path.stringByStandardizingPath;
  NSString *name = p.lastPathComponent;
  if (!name.length || [name isEqualToString:@"/"] || [name hasPrefix:@"."]) return nil;
  // The global context's own folder (Chromium's profile under the root).
  if ([name caseInsensitiveCompare:@"Default"] == NSOrderedSame) return nil;
  // Its parent must BE the root, however either is spelt (/tmp is
  // /private/tmp; Foundation's standardising drops /private only from a
  // path that exists, so the store, not made yet, and the root differ).
  NSString *parent = FRRealPath(p.stringByDeletingLastPathComponent);
  if (!parent || ![parent isEqualToString:_rootRealPath]) return nil;
  // Spelt under the root exactly as CEF got it: CEF checks cache_path
  // against root_cache_path by its spelling.
  return [_rootCachePath stringByAppendingPathComponent:name];
}

- (BOOL)isProfileInUse:(nullable NSString *)profilePath {
  NSString *p = [self validProfilePath:profilePath];
  if (!p) return NO;
  return _profiles.count(p.fileSystemRepresentation) > 0;
}

- (CefRefPtr<CefRequestContext>)acquireRequestContextForProfilePath:(NSString *)profilePath {
  if (_shutDown) return nullptr;
  NSString *p = [self validProfilePath:profilePath];
  if (!p) return nullptr;
  std::string key = p.fileSystemRepresentation;
  FRProfileContext &entry = _profiles[key];
  if (!entry.context) {
    CefRequestContextSettings settings;
    CefString(&settings.cache_path) = key;
    settings.persist_session_cookies = true;  // as the global context (start…)
    entry.context = CefRequestContext::CreateContext(settings, fused::CreateProfileContextHandler());
    if (!entry.context) {
      _profiles.erase(key);
      return nullptr;
    }
  }
  entry.users++;
  return entry.context;
}

- (void)releaseRequestContextForProfilePath:(NSString *)profilePath {
  NSString *p = [self validProfilePath:profilePath];
  if (!p) return;
  auto it = _profiles.find(p.fileSystemRepresentation);
  if (it == _profiles.end()) return;
  if (--it->second.users > 0) return;
  _profiles.erase(it);  // this side's last reference; CEF frees the rest
}

+ (int)chromeMajorVersion {
  return CHROME_VERSION_MAJOR;
}

+ (nullable instancetype)startWithEngineDirectory:(NSString *)engineDir
                                        cachePath:(NSString *)cachePath
                                 userAgentProduct:(NSString *)product
                        scriptMessageHandlerNames:(NSArray<NSString *> *)handlerNames {
  if (g_engine) return g_engine;
  if (![NSThread isMainThread]) {
    g_lastError = @"FRChromiumEngine must start on the main thread";
    return nil;
  }
  NSString *framework = [engineDir stringByAppendingPathComponent:@"Chromium Embedded Framework.framework"];
  NSString *libcef = [framework stringByAppendingPathComponent:@"Chromium Embedded Framework"];
  NSString *helper = [engineDir stringByAppendingPathComponent:
                      @"Fused Render Helper.app/Contents/MacOS/Fused Render Helper"];
  NSFileManager *fm = [NSFileManager defaultManager];
  if (![fm isExecutableFileAtPath:libcef]) {
    g_lastError = [NSString stringWithFormat:@"missing %@", libcef];
    return nil;
  }
  if (![fm isExecutableFileAtPath:helper]) {
    g_lastError = [NSString stringWithFormat:@"missing %@", helper];
    return nil;
  }
  if (!FRPatchNSApplication()) {
    g_lastError = @"could not make NSApplication conform to CefAppProtocol";
    return nil;
  }
  // The framework is loaded by path (not from the app bundle's Frameworks
  // dir, where CefScopedLibraryLoader would look): every CEF call below
  // resolves through this.
  if (!cef_load_library(libcef.fileSystemRepresentation)) {
    g_lastError = [NSString stringWithFormat:@"cef_load_library failed for %@", libcef];
    return nil;
  }

  FRChromiumEngine *engine = [[FRChromiumEngine alloc] init];
  engine->_handlerNames = [handlerNames mutableCopy] ?: [NSMutableArray array];
  engine->_views = [NSHashTable weakObjectsHashTable];
  engine->_rootCachePath = [cachePath copy];
  engine->_rootRealPath = FRRealPath(cachePath) ?: cachePath.stringByStandardizingPath;
  dispatch_semaphore_t wake = dispatch_semaphore_create(0);
  engine->_wake = wake;
  __weak FRChromiumEngine *weakEngine = engine;
  engine->_app = new fused::FRCefApp([weakEngine, wake](int64_t delayMs) {
    // A main thread blocked in pumpUntil: never reaches the main queue:
    // wake it directly.
    if (g_pumpWaiting.load(std::memory_order_acquire)) dispatch_semaphore_signal(wake);
    // "Called from any thread": hop to the main queue before touching state.
    dispatch_async(dispatch_get_main_queue(), ^{
      [weakEngine scheduleWorkAfterMilliseconds:delayMs];
    });
  });

  CefSettings settings;
  // D1761. The macOS sandbox is applied by each helper itself
  // (FRHelperMain.mm, CefScopedSandboxContext → the framework's
  // libcef_sandbox.dylib); the browser process (this one, Python) links
  // nothing for it. On unless FR_NO_SANDBOX=1 (a debugging run) or the main
  // bundle does not contain the engine (below); `sandboxed` / `sandboxNote`
  // report the outcome, which mac.py logs once at start.
  const char *noSandbox = getenv("FR_NO_SANDBOX");
  NSString *sandboxNote = nil;
  if (noSandbox && noSandbox[0] == '1') sandboxNote = @"FR_NO_SANDBOX=1";
  settings.no_sandbox = sandboxNote ? 1 : 0;
  settings.external_message_pump = true;
  settings.multi_threaded_message_loop = false;
  // This process is Python with its own argv (`-m fused_render.app`, say):
  // none of it is a Chromium switch.
  settings.command_line_args_disabled = true;
  CefString(&settings.framework_dir_path) = framework.fileSystemRepresentation;
  // `main_bundle_path` travels to every helper as --main-bundle-path and
  // becomes the outer bundle of browser and helpers alike; two things hang
  // off it. Chromium's AmIBundled() is "outer bundle ends in .app" (a
  // non-bundled host — python -m fused_render.app, whose "bundle" is
  // .venv/bin — made the GPU helper look for libGLESv2.dylib beside its
  // own executable and exit), and the base bundle ID names the Mach
  // rendezvous port every child looks up at start, so browser and helpers
  // must derive it from the SAME bundle (left unset, the helpers used their
  // own .app's ID, the browser Chromium's default, and every child died
  // with "Unknown service name"). A real .app host is that bundle; any
  // other host borrows the helper's.
  //
  // The sandbox adds a third: every helper's seatbelt policy lets it read
  // the browser process's own bundle (Chromium's kParamBundlePath) and
  // little else, and a helper loads the CEF framework only AFTER it has
  // entered the sandbox (FRHelperMain.mm). So that bundle must CONTAIN the
  // engine dir (checked below): the shipped app does
  // (Contents/Frameworks/FusedChromium). A non-.app host borrows the
  // nearest .app the engine dir sits in for `main_bundle_path` only; that
  // never widens what a sandboxed helper may read.
  NSString *mainBundle = [[NSBundle mainBundle] bundlePath];
  if (![mainBundle hasSuffix:@".app"]) {
    NSString *enclosing = nil;
    for (NSString *p = engineDir.stringByStandardizingPath; p.length > 1;
         p = p.stringByDeletingLastPathComponent) {
      if ([p.pathExtension isEqualToString:@"app"]) {
        enclosing = p;
        break;
      }
    }
    mainBundle = enclosing ?: [engineDir stringByAppendingPathComponent:@"Fused Render Helper.app"];
  }
  CefString(&settings.main_bundle_path) = mainBundle.fileSystemRepresentation;
  // A sandboxed helper whose readable bundle does not contain the engine
  // cannot load the framework, and a GPU process that cannot start is FATAL
  // for the whole (Python) process. Such a host (a dev checkout's python)
  // runs unsandboxed rather than not at all.
  // Chromium hands every sandboxed helper the BROWSER PROCESS's real main
  // bundle ([NSBundle mainBundle], not `main_bundle_path`) as the one tree
  // it may read (seatbelt param bundle-path). Measured 2026-12-22 (engine-by-os
  // experiment): an engine in its own .app named as main_bundle_path, a
  // symlink into the host bundle, or a non-.app host whose engine sits in some
  // .app all start sandboxed helpers that cannot open the framework, and the
  // GPU process failing is FATAL for the whole process. So the check is
  // against that bundle only; anything else runs unsandboxed.
  if (!settings.no_sandbox) {
    NSString *bundleReal = FRRealPath([[NSBundle mainBundle] bundlePath]);
    NSString *engineReal = FRRealPath(engineDir);
    if (!bundleReal || !engineReal ||
        ![engineReal hasPrefix:[bundleReal stringByAppendingString:@"/"]]) {
      sandboxNote = [NSString stringWithFormat:@"the engine %@ is not inside the app bundle %@",
                                               engineDir, [[NSBundle mainBundle] bundlePath]];
      settings.no_sandbox = 1;
    }
  }
  CefString(&settings.browser_subprocess_path) = helper.fileSystemRepresentation;
  CefString(&settings.root_cache_path) = cachePath.fileSystemRepresentation;
  CefString(&settings.cache_path) = cachePath.fileSystemRepresentation;
  // `user_agent_product` REPLACES the Chrome/NN token (it is not appended):
  // keep a Chrome token for pages that sniff it, then our marker.
  // A product that names its own Chrome token is the whole product (D1751:
  // the app reports a current Chrome major, since sites such as Slack turn
  // away a Chrome as old as this engine's).
  NSString *ua = [product hasPrefix:@"Chrome/"]
      ? product
      : [NSString stringWithFormat:@"Chrome/%d.0.0.0 %@", CHROME_VERSION_MAJOR, product];
  CefString(&settings.user_agent_product) = ua.UTF8String;
  CefString(&settings.log_file) =
      [cachePath stringByAppendingPathComponent:@"cef.log"].fileSystemRepresentation;
  settings.log_severity = LOGSEVERITY_WARNING;
  // Windowed browsers cannot be transparent: an opaque colour matching the
  // window's background keeps the first frame from flashing white.
  settings.background_color = CefColorSetARGB(255, 0x13, 0x14, 0x17);
  settings.persist_session_cookies = true;

  NSArray<NSString *> *argv = [[NSProcessInfo processInfo] arguments];
  std::vector<std::string> args;
  std::vector<char *> argvp;
  for (NSString *a in argv) args.push_back(a.UTF8String);
  for (std::string &a : args) argvp.push_back(&a[0]);
  CefMainArgs mainArgs((int)argvp.size(), argvp.data());
  if (!CefInitialize(mainArgs, settings, engine->_app, nullptr)) {
    g_lastError = [NSString stringWithFormat:@"CefInitialize failed (exit code %d)", CefGetExitCode()];
    return nil;
  }
  engine->_cefVersion = [NSString stringWithFormat:@"%d.%d.%d+chromium-%d.%d.%d.%d",
                         CEF_VERSION_MAJOR, CEF_VERSION_MINOR, CEF_VERSION_PATCH,
                         CHROME_VERSION_MAJOR, CHROME_VERSION_MINOR, CHROME_VERSION_BUILD,
                         CHROME_VERSION_PATCH];
  engine->_sandboxed = settings.no_sandbox ? NO : YES;
  engine->_sandboxNote = sandboxNote;
  g_engine = engine;
  g_lastError = nil;
  return engine;
}

// ---- the external message pump (cefclient's MainMessageLoopExternalPump) ----
//
// CEF asks for a pump run through OnScheduleMessagePumpWork(delay); exactly
// one timer is pending at a time, a new request cancels and reschedules it,
// and a request arriving while a run is in progress (a modal panel or a
// context-menu tracking loop spun the run loop under CefDoMessageLoopWork)
// is remembered and honoured right after that run, never nested.

- (void)scheduleWorkAfterMilliseconds:(int64_t)delayMs {
  if (_shutDown) return;
  if (delayMs <= 0) {
    [self performWorkNow];
    return;
  }
  [self setTimerMilliseconds:delayMs];
}

- (void)performWorkNow {
  if (_pumpActive) {
    // Re-entrant request: finish the current run first, then come back.
    _pumpReentrancyDetected = YES;
    return;
  }
  [self cancelTimer];
  _pumpActive = YES;
  _pumpReentrancyDetected = NO;
  CefDoMessageLoopWork();
  _pumpActive = NO;
  if (_shutDown) return;
  if (_pumpReentrancyDetected) {
    _pumpReentrancyDetected = NO;
    // Soon, on the next turn: not synchronously inside this frame.
    [self setTimerMilliseconds:1];
  } else if (!_pumpTimer) {
    // cefclient's fallback: a run at the maximum delay whenever nothing is
    // pending. CEF does not ask for a run for every task that becomes
    // ready (a navigation stalled right after OnBeforeBrowse without it,
    // with the main thread idle), so the pump is never left unarmed.
    [self setTimerMilliseconds:kMaxTimerDelayMs];
  }
}

// A synchronous wait for Chromium, for the live resize (FRChromiumView.mm):
// the window's frame must not commit before the page has drawn at the new
// size. Chrome's own windows get this from Chromium (views'
// NativeWidgetNSWindowBridge drives ui::CATransactionCoordinator, whose
// pre-commit handler runs UI-thread tasks until the compositor frame of the
// new size has arrived); a browser hosted in a plain NSView never does, and
// libcef exports no way in. So the view blocks here instead, running CEF's
// work as it is scheduled — the browser-side compositor frame and the page's
// answer both need the UI thread — until it has its answer.
- (BOOL)isPumping {
  return _pumpActive;
}

- (BOOL)pumpUntil:(BOOL (^)(void))done timeoutMilliseconds:(double)timeoutMs {
  if (_pumpActive || _shutDown) return NO;
  [self cancelTimer];
  g_pumpWaiting.store(true, std::memory_order_release);
  while (dispatch_semaphore_wait(_wake, DISPATCH_TIME_NOW) == 0) {
  }  // the last wait's leftovers (a few at most): one run below covers them
  const CFTimeInterval deadline = CACurrentMediaTime() + timeoutMs / 1000.0;
  BOOL ok = NO;
  while (YES) {
    _pumpActive = YES;
    _pumpReentrancyDetected = NO;
    CefDoMessageLoopWork();
    _pumpActive = NO;
    if (_shutDown) {
      g_pumpWaiting.store(false, std::memory_order_release);
      return NO;
    }
    if (done()) {
      ok = YES;
      break;
    }
    CFTimeInterval left = deadline - CACurrentMediaTime();
    if (left <= 0) break;
    // Woken by the next schedule request; the cap covers work CEF asked
    // for with a delay (the signal came early) and any request it skipped.
    CFTimeInterval nap = MIN(left, 0.004);
    dispatch_semaphore_wait(_wake, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(nap * NSEC_PER_SEC)));
  }
  g_pumpWaiting.store(false, std::memory_order_release);
  // Back to the run-loop pump; the main-queue blocks queued meanwhile just
  // run it again.
  if (!_pumpTimer) [self setTimerMilliseconds:1];
  return ok;
}

- (void)setTimerMilliseconds:(int64_t)delayMs {
  if (delayMs > kMaxTimerDelayMs) delayMs = kMaxTimerDelayMs;
  [self cancelTimer];
  __weak FRChromiumEngine *weakSelf = self;
  _pumpTimer = [NSTimer scheduledTimerWithTimeInterval:(double)delayMs / 1000.0
                                               repeats:NO
                                                 block:^(NSTimer *t) {
    FRChromiumEngine *me = weakSelf;
    if (!me) return;
    me->_pumpTimer = nil;
    [me performWorkNow];
  }];
  // Common modes: a modal panel or a menu must not starve the pump.
  [[NSRunLoop mainRunLoop] addTimer:_pumpTimer forMode:NSRunLoopCommonModes];
}

- (void)cancelTimer {
  [_pumpTimer invalidate];
  _pumpTimer = nil;
}

// ---- views and auxiliary browsers ----

- (void)registerView:(FRChromiumView *)view {
  [_views addObject:view];
}

- (void)unregisterView:(FRChromiumView *)view {
  [_views removeObject:view];
}

- (void)trackAuxiliaryBrowser:(CefRefPtr<CefBrowser>)browser {
  _auxBrowsers.push_back(browser);
}

- (void)forgetAuxiliaryBrowser:(CefRefPtr<CefBrowser>)browser {
  for (auto it = _auxBrowsers.begin(); it != _auxBrowsers.end(); ++it) {
    if ((*it)->IsSame(browser)) {
      _auxBrowsers.erase(it);
      return;
    }
  }
}

- (void)shutdown {
  if (_shutDown) return;
  // Every browser must be closed before CefShutdown; closing is
  // asynchronous (DoClose → OnBeforeClose), so pump until they are gone,
  // bounded — a quit must not hang on a stuck renderer.
  for (FRChromiumView *view in [_views allObjects]) [view closeBrowser];
  for (auto &b : std::vector<CefRefPtr<CefBrowser>>(_auxBrowsers)) b->GetHost()->CloseBrowser(true);
  NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:3.0];
  while ([self anyBrowserAlive] && [deadline timeIntervalSinceNow] > 0) {
    CefDoMessageLoopWork();
    [[NSRunLoop mainRunLoop] runMode:NSDefaultRunLoopMode
                          beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
  }
  _shutDown = YES;
  [self cancelTimer];
  // Every request context goes before CefShutdown: the views' own
  // references (a view that never loaded anything still holds one), then
  // the engine's.
  for (FRChromiumView *view in [_views allObjects]) [view releaseProfileContext];
  _profiles.clear();
  CefShutdown();
  g_engine = nil;
}

- (BOOL)anyBrowserAlive {
  if (!_auxBrowsers.empty()) return YES;
  for (FRChromiumView *view in _views) {
    if ([view hasBrowser]) return YES;
  }
  return NO;
}

@end
