// The CefApp shared by the browser process (inside FusedChromium.framework)
// and the helper processes (FRHelperMain.mm). Browser side: the external
// message pump. Render side: the `window.webkit.messageHandlers.<name>`
// shim that turns a page's postMessage into a process message the view's
// client forwards to its delegate, and the pointer-lock shim (FRCefApp.cc).
#pragma once

#include <functional>
#include <map>
#include <string>
#include <vector>

#include "include/cef_app.h"
#include "include/cef_browser_process_handler.h"
#include "include/cef_render_process_handler.h"
#include "include/cef_request_context.h"
#include "include/cef_request_context_handler.h"
#include "include/cef_v8.h"

namespace fused {

// extra_info key carrying the handler names to the renderer, and the process
// message a shim sends back: [name, json-body].
extern const char kHandlerNamesKey[];
extern const char kScriptMessage[];
// Pointer lock (the shim in FRCefApp.cc, the cursor capture in
// FRChromiumView.mm). A frame asks or lets go: [bool want]. The view answers,
// and reports every later loss: [bool locked]. While locked it sends the
// mouse's movement: [dx, dy] in points.
extern const char kPointerLockRequest[];
extern const char kPointerLockState[];
extern const char kPointerLockMove[];
// The main frame's report that it has drawn at its current size, two
// animation frames after each window `resize` (and once at start):
// [innerWidth, innerHeight, devicePixelRatio]. The view waits for it during
// a live resize (FRChromiumView.mm).
extern const char kResizeAck[];
// Screen sharing (D1785 / SPEC BT-30; the shim in FRCefApp.cc, the answer in
// FRChromiumView.mm). One shim per script context (a frame's page and any
// isolated world each have one), named by `ctx`, an id unique in its
// renderer. A getDisplayMedia asks the view to pick what to share: [int seq,
// int ctx]. The view answers [int seq, int ctx, string source, string error]
// (source empty when refused). A context reports whether it holds a live
// share: [bool on, int ctx].
extern const char kScreenPick[];
extern const char kScreenPicked[];
extern const char kScreenState[];
extern const char kCameraState[];

// The automatic-downloads defaults every request context gets (see the
// definition): the global one at start-up (OnContextInitialized), each
// browser profile's when it is made (ProfileContextHandler). UI thread.
void AllowAutomaticDownloads(CefRefPtr<CefRequestContext> context);

// The handler a browser profile's request context is created with
// (FRChromiumEngine acquireRequestContextForProfilePath:): it repeats the
// global context's start-up settings once the new context is up
// (D1741 / SPEC BT-15).
CefRefPtr<CefRequestContextHandler> CreateProfileContextHandler();

class FRCefApp : public CefApp,
                 public CefBrowserProcessHandler,
                 public CefRenderProcessHandler {
 public:
  // Browser process: called on the UI thread when CEF wants
  // CefDoMessageLoopWork() run after `delay_ms` (<=0: now).
  using ScheduleFn = std::function<void(int64_t delay_ms)>;
  explicit FRCefApp(ScheduleFn schedule = nullptr) : schedule_(std::move(schedule)) {}

  // CefApp
  CefRefPtr<CefBrowserProcessHandler> GetBrowserProcessHandler() override { return this; }
  CefRefPtr<CefRenderProcessHandler> GetRenderProcessHandler() override { return this; }
  void OnBeforeCommandLineProcessing(const CefString& process_type,
                                     CefRefPtr<CefCommandLine> command_line) override;

  // CefBrowserProcessHandler
  void OnScheduleMessagePumpWork(int64_t delay_ms) override;
  // Profile settings the windows need before the first page loads (the
  // automatic-downloads limiter; see the definition).
  void OnContextInitialized() override;
  // A second process started on the same profile (a relaunch successor
  // racing the predecessor): the default would open a Chrome-style window
  // in THIS process; true says "handled" (the successor falls back to
  // WebKit until this one is gone).
  bool OnAlreadyRunningAppRelaunch(CefRefPtr<CefCommandLine> command_line,
                                   const CefString& current_directory) override {
    return true;
  }

  // CefRenderProcessHandler
  void OnBrowserCreated(CefRefPtr<CefBrowser> browser,
                        CefRefPtr<CefDictionaryValue> extra_info) override;
  void OnBrowserDestroyed(CefRefPtr<CefBrowser> browser) override {
    handler_names_.erase(browser->GetIdentifier());
  }
  void OnContextCreated(CefRefPtr<CefBrowser> browser,
                        CefRefPtr<CefFrame> frame,
                        CefRefPtr<CefV8Context> context) override;
  void OnContextReleased(CefRefPtr<CefBrowser> browser,
                         CefRefPtr<CefFrame> frame,
                         CefRefPtr<CefV8Context> context) override;
  bool OnProcessMessageReceived(CefRefPtr<CefBrowser> browser,
                                CefRefPtr<CefFrame> frame,
                                CefProcessId source_process,
                                CefRefPtr<CefProcessMessage> message) override;

  // Render process: the screen-share shim of context `ctx` says it holds a
  // live share (or no longer does); remembered so a context going away with
  // a share on reports it over (OnContextReleased).
  void NoteScreenLive(int ctx, bool on);
  void NoteCameraLive(int ctx, bool on);

 private:
  ScheduleFn schedule_;
  // Render process: handler names per browser id (OnBrowserCreated).
  std::map<int, std::vector<std::string>> handler_names_;
  // Render process: the pointer-lock shim's `deliver` function per frame id,
  // with the context it belongs to (dropped in OnContextReleased).
  struct PointerLockShim {
    CefRefPtr<CefV8Context> context;
    CefRefPtr<CefV8Value> deliver;
  };
  std::map<std::string, PointerLockShim> pointer_lock_;
  // Render process: the screen-share shim's `deliver` per context id, and
  // whether that context last reported a live share (dropped, and the share
  // reported over, in OnContextReleased).
  struct ScreenShareShim {
    CefRefPtr<CefV8Context> context;
    CefRefPtr<CefV8Value> deliver;
    bool live = false;
    bool cam = false;  // a camera track of this context is live (D1788)
  };
  std::map<int, ScreenShareShim> screen_share_;
  int next_share_ctx_ = 0;

  IMPLEMENT_REFCOUNTING(FRCefApp);
  DISALLOW_COPY_AND_ASSIGN(FRCefApp);
};

}  // namespace fused
