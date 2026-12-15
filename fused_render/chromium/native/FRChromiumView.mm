// FRChromiumView: one CEF browser inside an NSView, with a CefClient that
// turns Chromium's callbacks into FRChromiumViewDelegate questions.
#import "FRChromiumView.h"
#import "FRChromiumInternal.h"

#import <QuartzCore/QuartzCore.h>

#include <map>
#include <string>
#include <vector>

#include "include/cef_browser.h"
#include "include/cef_client.h"
#include "include/cef_context_menu_handler.h"
#include "include/cef_devtools_message_observer.h"
#include "include/cef_dialog_handler.h"
#include "include/cef_display_handler.h"
#include "include/cef_download_handler.h"
#include "include/cef_jsdialog_handler.h"
#include "include/cef_life_span_handler.h"
#include "include/cef_load_handler.h"
#include "include/cef_parser.h"
#include "include/cef_permission_handler.h"
#include "include/cef_request_handler.h"
#include "include/cef_version.h"
#include "include/wrapper/cef_helpers.h"

#include "FRCefApp.h"
#include "FRTabPolicy.h"

// ---- helpers -----------------------------------------------------------------------

static NSString *FRString(const CefString &s) {
  std::string u = s.ToString();
  return [NSString stringWithUTF8String:u.c_str()] ?: @"";
}

static NSURL *_Nullable FRURL(const CefString &s) {
  if (s.empty()) return nil;
  return [NSURL URLWithString:FRString(s)];
}

static NSString *FRIdentifier(NSString *suffix) {
  return [@"WKMenuItemIdentifier" stringByAppendingString:suffix];
}

// Our own context-menu commands (CEF's defaults cover editing + back/forward).
enum FRMenuCommand {
  FR_MENU_OPEN_LINK = MENU_ID_USER_FIRST,
  FR_MENU_COPY_LINK,
  FR_MENU_DOWNLOAD_LINK,
  FR_MENU_OPEN_IMAGE,
  FR_MENU_COPY_IMAGE_URL,
  FR_MENU_DOWNLOAD_IMAGE,
  FR_MENU_OPEN_MEDIA,
  FR_MENU_DOWNLOAD_MEDIA,
  FR_MENU_RELOAD,
  FR_MENU_INSPECT,
};

// ---- FRNavigationAction -----------------------------------------------------------------

@interface FRNavigationAction ()
- (instancetype)initWithURL:(nullable NSURL *)url
                  mainFrame:(BOOL)mainFrame
                targetFrame:(BOOL)targetFrame
                userGesture:(BOOL)gesture
                   download:(BOOL)download
                  modifiers:(NSUInteger)modifiers
                     button:(NSInteger)button;
@end

@implementation FRNavigationAction
- (instancetype)initWithURL:(nullable NSURL *)url
                  mainFrame:(BOOL)mainFrame
                targetFrame:(BOOL)targetFrame
                userGesture:(BOOL)gesture
                   download:(BOOL)download
                  modifiers:(NSUInteger)modifiers
                     button:(NSInteger)button {
  if ((self = [super init])) {
    _URL = url;
    _isMainFrame = mainFrame;
    _hasTargetFrame = targetFrame;
    _isUserGesture = gesture;
    _isDownload = download;
    _modifierFlags = modifiers;
    _buttonNumber = button;
  }
  return self;
}
@end

// ---- the view's private surface the client calls -------------------------------------------

@interface FRChromiumView ()
@property(nonatomic, readwrite, nullable) NSURL *URL;
@property(nonatomic, readwrite, copy) NSString *title;
@property(nonatomic, readwrite) BOOL isLoading;
@property(nonatomic, readwrite) BOOL canGoBack;
@property(nonatomic, readwrite) BOOL canGoForward;
- (void)browserCreated:(CefRefPtr<CefBrowser>)browser;
- (void)browserClosed;
- (void)popupAborted;
- (void)popupCreationStarted;
- (void)addressChanged:(const CefString &)url;
- (void)mainFrameLoaded;
- (CefRefPtr<CefClient>)client;
- (FRChromiumEngine *)engine;
- (cef_color_t)backgroundCefColor;
- (void)requestPointerLockForFrame:(CefRefPtr<CefFrame>)frame;
- (void)releasePointerLockForFrame:(CefRefPtr<CefFrame>)frame;
- (void)endPointerLock;
- (void)resizeAckWidth:(double)w height:(double)h scale:(double)dpr;
- (void)resetResizeAck;
- (void)devToolsResult:(int)messageId success:(BOOL)success json:(NSString *)json;
- (void)devToolsEvent:(NSString *)method json:(NSString *)json;
- (void)devToolsAgentDetached;
- (void)requestTabPopupWithURL:(NSURL *)url userGesture:(BOOL)gesture;
- (void)scheduleBrowserViewTeardown;
- (CefRefPtr<CefDictionaryValue>)extraInfo;
@end

// A DevTools window CEF opens for Inspect Element: its own top-level window,
// tracked by the engine so quit closes it before CefShutdown.
class FRDevToolsClient : public CefClient, public CefLifeSpanHandler {
 public:
  explicit FRDevToolsClient(FRChromiumEngine *engine) : engine_(engine) {}
  CefRefPtr<CefLifeSpanHandler> GetLifeSpanHandler() override { return this; }
  void OnAfterCreated(CefRefPtr<CefBrowser> browser) override {
    [engine_ trackAuxiliaryBrowser:browser];
  }
  void OnBeforeClose(CefRefPtr<CefBrowser> browser) override {
    [engine_ forgetAuxiliaryBrowser:browser];
  }

 private:
  FRChromiumEngine *__weak engine_;
  IMPLEMENT_REFCOUNTING(FRDevToolsClient);
};

// The answers to `callDevToolsMethod:` (CEF's UI thread is the main thread
// here, so they arrive on it). Registered on first use only: a window's view
// never calls a method and never carries one.
class FRDevToolsObserver : public CefDevToolsMessageObserver {
 public:
  explicit FRDevToolsObserver(FRChromiumView *view) : view_(view) {}
  void OnDevToolsMethodResult(CefRefPtr<CefBrowser> browser,
                              int message_id,
                              bool success,
                              const void *result,
                              size_t result_size) override {
    NSString *json = [[NSString alloc] initWithBytes:result
                                              length:result_size
                                            encoding:NSUTF8StringEncoding] ?: @"";
    [view_ devToolsResult:message_id success:success json:json];
  }

  // Events (Page.frameNavigated, …): copied here — `params` lives only for
  // this call — and handed to the view, which delivers them on a later
  // main-queue turn, only while its delegate listens.
  void OnDevToolsEvent(CefRefPtr<CefBrowser> browser,
                       const CefString &method,
                       const void *params,
                       size_t params_size) override {
    FRChromiumView *view = view_;
    if (!view) return;
    if (![view.delegate respondsToSelector:@selector(chromiumView:didReceiveDevToolsEvent:paramsJSON:)]) {
      return;
    }
    NSString *json = nil;
    if (params && params_size) {
      json = [[NSString alloc] initWithBytes:params length:params_size encoding:NSUTF8StringEncoding];
    }
    [view devToolsEvent:FRString(method) json:json.length ? json : @"{}"];
  }

  void OnDevToolsAgentDetached(CefRefPtr<CefBrowser> browser) override {
    [view_ devToolsAgentDetached];
  }

 private:
  FRChromiumView *__weak view_;
  IMPLEMENT_REFCOUNTING(FRDevToolsObserver);
};

// ---- the CefClient ---------------------------------------------------------------------------

namespace {

class FRClient : public CefClient,
                 public CefLifeSpanHandler,
                 public CefLoadHandler,
                 public CefDisplayHandler,
                 public CefRequestHandler,
                 public CefDownloadHandler,
                 public CefJSDialogHandler,
                 public CefDialogHandler,
                 public CefPermissionHandler,
                 public CefContextMenuHandler {
 public:
  explicit FRClient(FRChromiumView *view) : view_(view) {}

  FRChromiumView *view() const { return view_; }
  id<FRChromiumViewDelegate> delegate() const { return view_ ? view_.delegate : nil; }

  // CefClient
  CefRefPtr<CefLifeSpanHandler> GetLifeSpanHandler() override { return this; }
  CefRefPtr<CefLoadHandler> GetLoadHandler() override { return this; }
  CefRefPtr<CefDisplayHandler> GetDisplayHandler() override { return this; }
  CefRefPtr<CefRequestHandler> GetRequestHandler() override { return this; }
  CefRefPtr<CefDownloadHandler> GetDownloadHandler() override { return this; }
  CefRefPtr<CefJSDialogHandler> GetJSDialogHandler() override { return this; }
  CefRefPtr<CefDialogHandler> GetDialogHandler() override { return this; }
  CefRefPtr<CefPermissionHandler> GetPermissionHandler() override { return this; }
  CefRefPtr<CefContextMenuHandler> GetContextMenuHandler() override { return this; }

  bool OnProcessMessageReceived(CefRefPtr<CefBrowser> browser,
                                CefRefPtr<CefFrame> frame,
                                CefProcessId source_process,
                                CefRefPtr<CefProcessMessage> message) override {
    if (web_tab_) {
      // A web tab's renderer installs no shim, so none of these should
      // come; one that does anyway (a compromised renderer) goes nowhere.
      const std::string name = message->GetName().ToString();
      return name == fused::kScriptMessage || name == fused::kPointerLockRequest ||
             name == fused::kResizeAck;
    }
    if (message->GetName() == fused::kPointerLockRequest) {
      // Any frame may hold the lock (a game inside an app's iframe).
      if (!frame) return true;
      if (message->GetArgumentList()->GetBool(0)) {
        [view_ requestPointerLockForFrame:frame];
      } else {
        [view_ releasePointerLockForFrame:frame];
      }
      return true;
    }
    if (message->GetName() == fused::kResizeAck) {
      if (!frame || !frame->IsMain()) return true;
      CefRefPtr<CefListValue> a = message->GetArgumentList();
      [view_ resizeAckWidth:a->GetDouble(0) height:a->GetDouble(1) scale:a->GetDouble(2)];
      return true;
    }
    if (message->GetName() != fused::kScriptMessage) return false;
    // Only the main frame drives the window chrome (the WebKit bridge
    // checked frameInfo.isMainFrame the same way).
    if (!frame || !frame->IsMain()) return true;
    CefRefPtr<CefListValue> args = message->GetArgumentList();
    NSString *name = FRString(args->GetString(0));
    NSString *json = FRString(args->GetString(1));
    id body = nil;
    if (json.length) {
      NSData *data = [json dataUsingEncoding:NSUTF8StringEncoding];
      body = [NSJSONSerialization JSONObjectWithData:data
                                             options:NSJSONReadingFragmentsAllowed
                                               error:nil];
      if (!body) body = json;
    }
    id<FRChromiumViewDelegate> d = delegate();
    if ([d respondsToSelector:@selector(chromiumView:didReceiveScriptMessage:body:)]) {
      [d chromiumView:view_ didReceiveScriptMessage:name body:body];
    }
    return true;
  }

  // ---- CefLifeSpanHandler ----
  bool OnBeforePopup(CefRefPtr<CefBrowser> browser,
                     CefRefPtr<CefFrame> frame,
                     int popup_id,
                     const CefString &target_url,
                     const CefString &target_frame_name,
                     CefLifeSpanHandler::WindowOpenDisposition target_disposition,
                     bool user_gesture,
                     const CefPopupFeatures &popupFeatures,
                     CefWindowInfo &windowInfo,
                     CefRefPtr<CefClient> &client,
                     CefBrowserSettings &settings,
                     CefRefPtr<CefDictionaryValue> &extra_info,
                     bool *no_javascript_access) override {
    if (web_tab_) {
      // A web tab never gets a native popup: the URL goes to the delegate
      // to open as a tab of the same profile (or to drop), and the popup
      // is cancelled — window.open() answers null.
      RequestTabPopup(target_url, user_gesture);
      return true;
    }
    // `window.open` and target=_blank both land here. The delegate decides
    // (a page of ours gets a window; an external URL goes to the browser;
    // anything else gets nothing) and hands back a view to host the popup.
    id<FRChromiumViewDelegate> d = delegate();
    if (![d respondsToSelector:@selector(chromiumView:createViewForPopupWithURL:)]) return true;
    FRChromiumView *popup = [d chromiumView:view_ createViewForPopupWithURL:FRURL(target_url)];
    if (!popup) return true;  // cancelled
    // A popup lives in its opener's request context: a web tab view (its
    // own profile, no shims) cannot host a shell page's popup.
    if (popup.isWebTab) return true;
    NSRect b = popup.bounds;
    windowInfo.SetAsChild((__bridge void *)popup,
                          CefRect(0, 0, (int)NSWidth(b), (int)NSHeight(b)));
    client = [popup client];
    extra_info = ExtraInfo([popup engine]);
    settings.background_color = [popup backgroundCefColor];
    pending_popups_[popup_id] = popup;
    // The popup's browser is now CEF's to create (asynchronously): the view
    // is `creating`, so a close before OnAfterCreated is honoured there and a
    // loadRequest: meanwhile waits instead of making a second browser.
    [popup popupCreationStarted];
    return false;
  }

  void OnBeforePopupAborted(CefRefPtr<CefBrowser> browser, int popup_id) override {
    // Creation failed after we handed a view out: the window the delegate
    // opened for it has nothing to show — let it close itself.
    auto it = pending_popups_.find(popup_id);
    if (it == pending_popups_.end()) return;
    FRChromiumView *popup = it->second;
    pending_popups_.erase(it);
    [popup popupAborted];
  }


  void OnAfterCreated(CefRefPtr<CefBrowser> browser) override {
    FRChromiumView *view = view_;
    if (!view) {
      // The view was released while its browser was being made (closed in
      // the ~100 ms of creation, its owner gone): nothing is left to honour
      // `_closeWhenCreated`, so close the orphan here, or its renderer
      // would run on with no view.
      closing_requested_ = true;
      browser->GetHost()->CloseBrowser(true);
      return;
    }
    [view browserCreated:browser];
  }

  bool DoClose(CefRefPtr<CefBrowser> browser) override {
    // (A web tab whose view is already gone falls through to the shell
    // path: there is no view left to tear down from here.)
    if (web_tab_ && view_) {
      // A web tab sits in a window it does not own (the hidden host window
      // or a shell window): CEF's standard close (false here) would send
      // performClose: to that window. True instead, and the browser goes
      // the other way CEF allows: its own child view is torn down, which
      // destroys it (OnBeforeClose follows).
      if (!closing_requested_) {
        // The page's own window.close(): the delegate closes the tab
        // (closeBrowser), or nobody listens and it closes here.
        id<FRChromiumViewDelegate> d = delegate();
        if ([d respondsToSelector:@selector(chromiumViewDidRequestClose:)]) {
          [d chromiumViewDidRequestClose:view_];
          return true;
        }
        closing_requested_ = true;
      }
      [view_ scheduleBrowserViewTeardown];
      return true;
    }
    // Two doors. `closeBrowser` (ours: the window is closing or has
    // closed): false lets CEF do its standard close — performClose: on
    // the top-level window if one is still there, a no-op otherwise, and
    // the browser is destroyed (OnBeforeClose follows). The page's own
    // `window.close()`: the delegate closes OUR window the way ⌘W does,
    // whose NSWindowWillClose notification destroys the browser — so true
    // here, or CEF would close the window a second time.
    if (closing_requested_) return false;
    id<FRChromiumViewDelegate> d = delegate();
    if ([d respondsToSelector:@selector(chromiumViewDidRequestClose:)]) {
      [d chromiumViewDidRequestClose:view_];
      return true;
    }
    return false;
  }

  void OnBeforeClose(CefRefPtr<CefBrowser> browser) override {
    [view_ browserClosed];
  }

  void set_closing_requested() { closing_requested_ = true; }

  // ---- CefLoadHandler ----
  void OnLoadingStateChange(CefRefPtr<CefBrowser> browser,
                            bool isLoading,
                            bool canGoBack,
                            bool canGoForward) override {
    view_.isLoading = isLoading;
    view_.canGoBack = canGoBack;
    view_.canGoForward = canGoForward;
  }

  void OnLoadStart(CefRefPtr<CefBrowser> browser,
                   CefRefPtr<CefFrame> frame,
                   TransitionType transition_type) override {
    // A new document in the frame that held the pointer lock: the lock ends.
    [view_ releasePointerLockForFrame:frame];
    // A new main document must answer resizes itself before the view waits on it.
    if (frame->IsMain()) [view_ resetResizeAck];
  }

  void OnLoadEnd(CefRefPtr<CefBrowser> browser,
                 CefRefPtr<CefFrame> frame,
                 int httpStatusCode) override {
    if (frame->IsMain()) [view_ mainFrameLoaded];
  }

  void OnLoadError(CefRefPtr<CefBrowser> browser,
                   CefRefPtr<CefFrame> frame,
                   ErrorCode errorCode,
                   const CefString &errorText,
                   const CefString &failedUrl) override {
    if (errorCode == ERR_ABORTED) return;  // cancelled: a hand-off, never a failure
    if (!frame->IsMain()) return;
    id<FRChromiumViewDelegate> d = delegate();
    if ([d respondsToSelector:@selector(chromiumView:didFailNavigationWithCode:URL:description:)]) {
      [d chromiumView:view_
          didFailNavigationWithCode:(NSInteger)errorCode
                                URL:FRURL(failedUrl)
                        description:FRString(errorText)];
    }
  }

  // ---- CefDisplayHandler ----
  void OnTitleChange(CefRefPtr<CefBrowser> browser, const CefString &title) override {
    view_.title = FRString(title);
  }

  void OnAddressChange(CefRefPtr<CefBrowser> browser,
                       CefRefPtr<CefFrame> frame,
                       const CefString &url) override {
    if (frame->IsMain()) [view_ addressChanged:url];
  }

  void OnFullscreenModeChange(CefRefPtr<CefBrowser> browser, bool fullscreen) override {
    id<FRChromiumViewDelegate> d = delegate();
    if ([d respondsToSelector:@selector(chromiumView:fullscreenDidChange:)]) {
      [d chromiumView:view_ fullscreenDidChange:fullscreen];
    }
  }

  // ---- CefRequestHandler ----
  bool OnBeforeBrowse(CefRefPtr<CefBrowser> browser,
                      CefRefPtr<CefFrame> frame,
                      CefRefPtr<CefRequest> request,
                      bool user_gesture,
                      bool is_redirect) override {
    // Every navigation of every frame of this page, like WebKit's
    // decidePolicyForNavigationAction. A ⌘-click arrives through
    // OnOpenURLFromTab instead (below); here the modifiers are the last
    // mouse-down's, so a plain click on a same-page link stays "allow".
    // A web tab first: the app's server and schemes are out of reach
    // (FRTabPolicy; the request handler checks every request again).
    if (web_tab_ && fused::TabMustBlockURL(request->GetURL().ToString())) return true;
    FRNavigationAction *action = [[FRNavigationAction alloc]
        initWithURL:FRURL(request->GetURL())
          mainFrame:frame->IsMain()
        targetFrame:YES
        userGesture:user_gesture
           download:false
          modifiers:0
             button:0];
    return Decide(action) != FRNavigationPolicyAllow;  // true cancels
  }

  bool OnOpenURLFromTab(CefRefPtr<CefBrowser> browser,
                        CefRefPtr<CefFrame> frame,
                        const CefString &target_url,
                        CefRequestHandler::WindowOpenDisposition target_disposition,
                        bool user_gesture) override {
    if (web_tab_) {
      // ⌘-click in a web tab: a new tab of the same profile.
      RequestTabPopup(target_url, user_gesture);
      return true;
    }
    // ⌘-click / middle-click on a link: "open in a new tab", which for a
    // window app is a new window — the policy's new_window_modifier case.
    FRNavigationAction *action = [[FRNavigationAction alloc]
        initWithURL:FRURL(target_url)
          mainFrame:YES
        targetFrame:YES
        userGesture:user_gesture
           download:false
          modifiers:NSEventModifierFlagCommand
             button:0];
    Decide(action);
    return true;  // never let Chromium open a tab it has no window for
  }

  void OnRenderProcessTerminated(CefRefPtr<CefBrowser> browser,
                                 TerminationStatus status,
                                 int error_code,
                                 const CefString &error_string) override {
    [view_ endPointerLock];
    [view_ resetResizeAck];
    id<FRChromiumViewDelegate> d = delegate();
    if ([d respondsToSelector:@selector(chromiumViewRenderProcessDidTerminate:)]) {
      [d chromiumViewRenderProcessDidTerminate:view_];
    }
  }

  // ---- CefDownloadHandler ----
  bool CanDownload(CefRefPtr<CefBrowser> browser,
                   const CefString &url,
                   const CefString &request_method) override {
    // Chromium downloads what it cannot show and what says `attachment`;
    // the response policy gets the same say WebKit's had.
    id<FRChromiumViewDelegate> d = delegate();
    SEL sel = @selector(chromiumView:decidePolicyForResponseWithMIMEType:isMainFrame:canShow:contentDisposition:);
    if (![d respondsToSelector:sel]) return true;
    FRNavigationPolicy p = [d chromiumView:view_
          decidePolicyForResponseWithMIMEType:nil
                                  isMainFrame:YES
                                      canShow:NO
                           contentDisposition:nil];
    return p == FRNavigationPolicyDownload;
  }

  bool OnBeforeDownload(CefRefPtr<CefBrowser> browser,
                        CefRefPtr<CefDownloadItem> download_item,
                        const CefString &suggested_name,
                        CefRefPtr<CefBeforeDownloadCallback> callback) override {
    id<FRChromiumViewDelegate> d = delegate();
    SEL sel = @selector(chromiumView:destinationForDownloadWithSuggestedFilename:URL:);
    NSString *dest = nil;
    if ([d respondsToSelector:sel]) {
      dest = [d chromiumView:view_
          destinationForDownloadWithSuggestedFilename:FRString(suggested_name)
                                                  URL:FRURL(download_item->GetURL())];
    } else if (web_tab_) {
      // A web tab saves into its profile's downloads folder, no panel.
      dest = TabDownloadPath(FRString(suggested_name));
    } else {
      return false;
    }
    if (!dest) return false;  // cancelled
    download_paths_[download_item->GetId()] = dest.UTF8String;
    callback->Continue(dest.UTF8String, false);
    return true;
  }

  void OnDownloadUpdated(CefRefPtr<CefBrowser> browser,
                         CefRefPtr<CefDownloadItem> download_item,
                         CefRefPtr<CefDownloadItemCallback> callback) override {
    id<FRChromiumViewDelegate> d = delegate();
    // A finished download is reported once, under the path OnBeforeDownload
    // chose: GetFullPath() of an interrupted download can be an intermediate
    // name or empty, and the delegate releases the name it reserved.
    bool ended = download_item->IsComplete() || download_item->IsInterrupted() ||
                 download_item->IsCanceled();
    if (!ended) return;
    NSString *path = FRString(download_item->GetFullPath());
    auto chosen = download_paths_.find(download_item->GetId());
    if (chosen == download_paths_.end()) {
      if (!download_item->IsComplete()) return;  // never ours, or already reported
    } else {
      path = [NSString stringWithUTF8String:chosen->second.c_str()];
      download_paths_.erase(chosen);
    }
    if (download_item->IsComplete()) {
      if ([d respondsToSelector:@selector(chromiumView:downloadDidFinish:)]) {
        [d chromiumView:view_ downloadDidFinish:path];
      }
    } else if (download_item->IsInterrupted() || download_item->IsCanceled()) {
      if ([d respondsToSelector:@selector(chromiumView:downloadDidFail:error:)]) {
        NSString *msg = download_item->IsCanceled()
            ? @"cancelled"
            : [NSString stringWithFormat:@"interrupted (%d)",
                                         (int)download_item->GetInterruptReason()];
        [d chromiumView:view_ downloadDidFail:path error:msg];
      }
    }
  }

  // ---- CefJSDialogHandler ----
  bool OnJSDialog(CefRefPtr<CefBrowser> browser,
                  const CefString &origin_url,
                  JSDialogType dialog_type,
                  const CefString &message_text,
                  const CefString &default_prompt_text,
                  CefRefPtr<CefJSDialogCallback> callback,
                  bool &suppress_message) override {
    // The delegate runs a modal NSAlert. Not from inside this callback:
    // a modal loop under CefDoMessageLoopWork would nest the pump and
    // freeze every other window. Answer on the next run-loop turn.
    id<FRChromiumViewDelegate> d = delegate();
    NSString *message = FRString(message_text);
    NSString *defaultText = FRString(default_prompt_text);
    FRChromiumView *view = view_;
    switch (dialog_type) {
      case JSDIALOGTYPE_ALERT: {
        if (![d respondsToSelector:@selector(chromiumView:runJavaScriptAlert:)]) return false;
        dispatch_async(dispatch_get_main_queue(), ^{
          [view.delegate chromiumView:view runJavaScriptAlert:message];
          callback->Continue(true, CefString());
        });
        return true;
      }
      case JSDIALOGTYPE_CONFIRM: {
        if (![d respondsToSelector:@selector(chromiumView:runJavaScriptConfirm:)]) return false;
        dispatch_async(dispatch_get_main_queue(), ^{
          BOOL ok = [view.delegate chromiumView:view runJavaScriptConfirm:message];
          callback->Continue(ok, CefString());
        });
        return true;
      }
      case JSDIALOGTYPE_PROMPT: {
        if (![d respondsToSelector:@selector(chromiumView:runJavaScriptPrompt:defaultText:)]) {
          return false;
        }
        dispatch_async(dispatch_get_main_queue(), ^{
          NSString *answer = [view.delegate chromiumView:view
                                     runJavaScriptPrompt:message
                                             defaultText:defaultText];
          callback->Continue(answer != nil, answer ? CefString(answer.UTF8String) : CefString());
        });
        return true;
      }
      default:
        break;
    }
    return false;  // Chromium's own dialog
  }

  bool OnBeforeUnloadDialog(CefRefPtr<CefBrowser> browser,
                            const CefString &message_text,
                            bool is_reload,
                            CefRefPtr<CefJSDialogCallback> callback) override {
    // A browser tab asks "Leave page?"; our windows never did (WebKit
    // offers no such hook). Leave without asking, as before.
    callback->Continue(true, CefString());
    return true;
  }

  // ---- CefDialogHandler ----
  bool OnFileDialog(CefRefPtr<CefBrowser> browser,
                    FileDialogMode mode,
                    const CefString &title,
                    const CefString &default_file_path,
                    const std::vector<CefString> &accept_filters,
                    const std::vector<CefString> &accept_extensions,
                    const std::vector<CefString> &accept_descriptions,
                    CefRefPtr<CefFileDialogCallback> callback) override {
    if (mode == FILE_DIALOG_SAVE) return false;  // Chromium's save panel
    id<FRChromiumViewDelegate> d = delegate();
    if (![d respondsToSelector:@selector(chromiumView:runOpenPanelAllowingMultiple:directories:)]) {
      return false;
    }
    FRChromiumView *view = view_;
    BOOL multiple = (mode == FILE_DIALOG_OPEN_MULTIPLE);
    BOOL folders = (mode == FILE_DIALOG_OPEN_FOLDER);
    // Same as the JS dialogs: the modal panel runs on the next turn.
    dispatch_async(dispatch_get_main_queue(), ^{
      NSArray<NSString *> *paths = [view.delegate chromiumView:view
                                  runOpenPanelAllowingMultiple:multiple
                                                   directories:folders];
      if (!paths) {
        callback->Cancel();
      } else {
        std::vector<CefString> out;
        for (NSString *p in paths) out.push_back(p.UTF8String);
        callback->Continue(out);
      }
    });
    return true;
  }

  // ---- CefPermissionHandler ----
  bool OnRequestMediaAccessPermission(CefRefPtr<CefBrowser> browser,
                                      CefRefPtr<CefFrame> frame,
                                      const CefString &requesting_origin,
                                      uint32_t requested_permissions,
                                      CefRefPtr<CefMediaAccessCallback> callback) override {
    // getUserMedia is all or nothing (a partial grant is rejected by CEF):
    // every requested kind must pass the delegate.
    bool ok = true;
    if (requested_permissions & (CEF_MEDIA_PERMISSION_DEVICE_AUDIO_CAPTURE |
                                 CEF_MEDIA_PERMISSION_DESKTOP_AUDIO_CAPTURE)) {
      ok = ok && Allow(@"microphone", requesting_origin);
    }
    if (requested_permissions & (CEF_MEDIA_PERMISSION_DEVICE_VIDEO_CAPTURE |
                                 CEF_MEDIA_PERMISSION_DESKTOP_VIDEO_CAPTURE)) {
      ok = ok && Allow(@"camera", requesting_origin);
    }
    callback->Continue(ok ? requested_permissions : CEF_MEDIA_PERMISSION_NONE);
    return true;
  }

  bool OnShowPermissionPrompt(CefRefPtr<CefBrowser> browser,
                              uint64_t prompt_id,
                              const CefString &requesting_origin,
                              uint32_t requested_permissions,
                              CefRefPtr<CefPermissionPromptCallback> callback) override {
    // MULTIPLE_DOWNLOADS is Chromium's automatic-downloads limiter: after a
    // page's first download, the next one prompts. Denying it latches the
    // tab to "downloads not allowed" until it navigates, so every later
    // download fails silently until a reload — it needs its own kind for the
    // delegate to grant.
    NSString *kind = @"other";
    if (requested_permissions & CEF_PERMISSION_TYPE_MULTIPLE_DOWNLOADS) kind = @"multiple_downloads";
    else if (requested_permissions & CEF_PERMISSION_TYPE_GEOLOCATION) kind = @"geolocation";
    else if (requested_permissions & CEF_PERMISSION_TYPE_NOTIFICATIONS) kind = @"notifications";
    else if (requested_permissions & CEF_PERMISSION_TYPE_CLIPBOARD) kind = @"clipboard";
    else if (requested_permissions & CEF_PERMISSION_TYPE_MIDI_SYSEX) kind = @"midi";
    else if (requested_permissions & CEF_PERMISSION_TYPE_CAMERA_STREAM) kind = @"camera";
    else if (requested_permissions & CEF_PERMISSION_TYPE_MIC_STREAM) kind = @"microphone";
    // Local Network Access (enforced from Chromium 142): a page reaching a
    // private or loopback address asks first.
    else if (requested_permissions & CEF_PERMISSION_TYPE_LOOPBACK_NETWORK) kind = @"loopback_network";
    else if (requested_permissions & CEF_PERMISSION_TYPE_LOCAL_NETWORK) kind = @"local_network";
    bool ok = Allow(kind, requesting_origin);
    callback->Continue(ok ? CEF_PERMISSION_RESULT_ACCEPT : CEF_PERMISSION_RESULT_DENY);
    return true;
  }

  // ---- CefContextMenuHandler ----
  void OnBeforeContextMenu(CefRefPtr<CefBrowser> browser,
                           CefRefPtr<CefFrame> frame,
                           CefRefPtr<CefContextMenuParams> params,
                           CefRefPtr<CefMenuModel> model) override {
    // CEF's default menu is editing + back/forward/print/view-source. The
    // link, image and media items a browser shows are added here, then the
    // delegate gets every item under WebKit's identifier to keep, retitle
    // or drop — the same curation WebKit's menu gets.
    int type = params->GetTypeFlags();
    int media = params->GetMediaType();
    CefString link = params->GetLinkUrl();
    CefString source = params->GetSourceUrl();
    bool is_link = (type & CM_TYPEFLAG_LINK) && !link.empty();
    bool is_image = media == CM_MEDIATYPE_IMAGE && !source.empty();
    bool is_media = (media == CM_MEDIATYPE_VIDEO || media == CM_MEDIATYPE_AUDIO) && !source.empty();
    bool editable = (type & CM_TYPEFLAG_EDITABLE) != 0;

    // Drop View Source and Print from the page menu (⌘P prints; the shell
    // is not somebody's page to view source of), keep Back/Forward.
    model->Remove(MENU_ID_VIEW_SOURCE);
    model->Remove(MENU_ID_PRINT);

    if (is_link) {
      if (model->GetCount() > 0) model->AddSeparator();
      model->AddItem(FR_MENU_OPEN_LINK, web_tab_ ? "Open Link in New Tab" : "Open Link in New Window");
      model->AddItem(FR_MENU_DOWNLOAD_LINK, "Download Linked File");
      model->AddItem(FR_MENU_COPY_LINK, "Copy Link");
    }
    if (is_image) {
      if (model->GetCount() > 0) model->AddSeparator();
      model->AddItem(FR_MENU_OPEN_IMAGE, web_tab_ ? "Open Image in New Tab" : "Open Image in New Window");
      model->AddItem(FR_MENU_DOWNLOAD_IMAGE, "Download Image");
      model->AddItem(FR_MENU_COPY_IMAGE_URL, "Copy Image Address");
    }
    if (is_media) {
      if (model->GetCount() > 0) model->AddSeparator();
      model->AddItem(FR_MENU_OPEN_MEDIA, web_tab_ ? "Open Media in New Tab" : "Open Media in New Window");
      model->AddItem(FR_MENU_DOWNLOAD_MEDIA, "Download Media");
    }
    if (!editable && !is_link && !is_image && !is_media && model->GetCount() == 0) {
      model->AddItem(FR_MENU_RELOAD, "Reload");
    }
    if (model->GetCount() > 0) model->AddSeparator();
    model->AddItem(FR_MENU_INSPECT, "Inspect Element");

    id<FRChromiumViewDelegate> d = delegate();
    SEL sel = @selector(chromiumView:titleForContextMenuItem:linkURL:imageURL:mediaURL:proposedTitle:);
    if (![d respondsToSelector:sel]) return;
    NSURL *linkURL = is_link ? FRURL(link) : nil;
    NSURL *imageURL = is_image ? FRURL(source) : nil;
    NSURL *mediaURL = is_media ? FRURL(source) : nil;
    for (size_t i = model->GetCount(); i-- > 0;) {
      if (model->GetTypeAt(i) != MENUITEMTYPE_COMMAND) continue;
      int cmd = model->GetCommandIdAt(i);
      NSString *ident = IdentifierFor(cmd);
      if (!ident) continue;
      NSString *title = FRString(model->GetLabelAt(i));
      NSString *kept = [d chromiumView:view_
               titleForContextMenuItem:ident
                               linkURL:linkURL
                              imageURL:imageURL
                              mediaURL:mediaURL
                         proposedTitle:title];
      if (!kept) {
        model->RemoveAt(i);
      } else if (![kept isEqualToString:title]) {
        model->SetLabelAt(i, kept.UTF8String);
      }
    }
    // No two separators in a row, none at the edges.
    for (size_t i = model->GetCount(); i-- > 0;) {
      if (model->GetTypeAt(i) != MENUITEMTYPE_SEPARATOR) continue;
      if (i == 0 || i == model->GetCount() - 1 ||
          model->GetTypeAt(i - 1) == MENUITEMTYPE_SEPARATOR) {
        model->RemoveAt(i);
      }
    }
  }

  bool OnContextMenuCommand(CefRefPtr<CefBrowser> browser,
                            CefRefPtr<CefFrame> frame,
                            CefRefPtr<CefContextMenuParams> params,
                            int command_id,
                            EventFlags event_flags) override {
    CefString link = params->GetLinkUrl();
    CefString source = params->GetSourceUrl();
    switch (command_id) {
      case FR_MENU_OPEN_LINK:
      case FR_MENU_OPEN_IMAGE:
      case FR_MENU_OPEN_MEDIA: {
        // Same door as window.open: the delegate decides window / browser.
        const CefString &url = command_id == FR_MENU_OPEN_LINK ? link : source;
        if (web_tab_) {
          RequestTabPopup(url, true);
          return true;
        }
        id<FRChromiumViewDelegate> d = delegate();
        if ([d respondsToSelector:@selector(chromiumView:createViewForPopupWithURL:)]) {
          FRChromiumView *popup = [d chromiumView:view_ createViewForPopupWithURL:FRURL(url)];
          if (popup) [popup loadRequest:[NSURLRequest requestWithURL:FRURL(url)]];
        }
        return true;
      }
      case FR_MENU_COPY_LINK:
        CopyString(FRString(link));
        return true;
      case FR_MENU_COPY_IMAGE_URL:
        CopyString(FRString(source));
        return true;
      case FR_MENU_DOWNLOAD_LINK:
        browser->GetHost()->StartDownload(link);
        return true;
      case FR_MENU_DOWNLOAD_IMAGE:
      case FR_MENU_DOWNLOAD_MEDIA:
        browser->GetHost()->StartDownload(source);
        return true;
      case FR_MENU_RELOAD:
        browser->Reload();
        return true;
      case FR_MENU_INSPECT: {
        CefWindowInfo info;
        CefBrowserSettings settings;
        CefPoint at(params->GetXCoord(), params->GetYCoord());
        browser->GetHost()->ShowDevTools(info, new FRDevToolsClient([view_ engine]), settings, at);
        return true;
      }
      default:
        return false;
    }
  }

  static CefRefPtr<CefDictionaryValue> ExtraInfo(FRChromiumEngine *engine) {
    CefRefPtr<CefDictionaryValue> info = CefDictionaryValue::Create();
    CefRefPtr<CefListValue> names = CefListValue::Create();
    size_t i = 0;
    for (NSString *n in [engine scriptMessageHandlerNames]) names->SetString(i++, n.UTF8String);
    info->SetList(fused::kHandlerNamesKey, names);
    return info;
  }

  // A web tab's renderer: no handler names and the web-tab mark, so it
  // installs no shim at all (FRCefApp::OnContextCreated).
  static CefRefPtr<CefDictionaryValue> WebTabExtraInfo() {
    CefRefPtr<CefDictionaryValue> info = CefDictionaryValue::Create();
    info->SetList(fused::kHandlerNamesKey, CefListValue::Create());
    info->SetBool(fused::kWebTabKey, true);
    return info;
  }

  // Set once, right after construction and before any browser exists.
  void set_web_tab() { web_tab_ = true; }
  bool web_tab() const { return web_tab_; }

 private:
  FRNavigationPolicy Decide(FRNavigationAction *action) {
    id<FRChromiumViewDelegate> d = delegate();
    if (![d respondsToSelector:@selector(chromiumView:decidePolicyForNavigationAction:)]) {
      return FRNavigationPolicyAllow;
    }
    return [d chromiumView:view_ decidePolicyForNavigationAction:action];
  }

  bool Allow(NSString *kind, const CefString &origin) {
    id<FRChromiumViewDelegate> d = delegate();
    if (![d respondsToSelector:@selector(chromiumView:allowPermission:forOrigin:)]) return false;
    return [d chromiumView:view_ allowPermission:kind forOrigin:FRURL(origin)];
  }

  static NSString *_Nullable IdentifierFor(int cmd) {
    switch (cmd) {
      case FR_MENU_OPEN_LINK: return FRIdentifier(@"OpenLinkInNewWindow");
      case FR_MENU_COPY_LINK: return FRIdentifier(@"CopyLink");
      case FR_MENU_DOWNLOAD_LINK: return FRIdentifier(@"DownloadLinkedFile");
      case FR_MENU_OPEN_IMAGE: return FRIdentifier(@"OpenImageInNewWindow");
      case FR_MENU_COPY_IMAGE_URL: return FRIdentifier(@"CopyImageURL");
      case FR_MENU_DOWNLOAD_IMAGE: return FRIdentifier(@"DownloadImage");
      case FR_MENU_OPEN_MEDIA: return FRIdentifier(@"OpenMediaInNewWindow");
      case FR_MENU_DOWNLOAD_MEDIA: return FRIdentifier(@"DownloadMedia");
      case FR_MENU_RELOAD: return FRIdentifier(@"Reload");
      case FR_MENU_INSPECT: return FRIdentifier(@"InspectElement");
      case MENU_ID_BACK: return FRIdentifier(@"GoBack");
      case MENU_ID_FORWARD: return FRIdentifier(@"GoForward");
      case MENU_ID_UNDO: return FRIdentifier(@"Undo");
      case MENU_ID_REDO: return FRIdentifier(@"Redo");
      case MENU_ID_CUT: return FRIdentifier(@"Cut");
      case MENU_ID_COPY: return FRIdentifier(@"Copy");
      case MENU_ID_PASTE: return FRIdentifier(@"Paste");
      case MENU_ID_DELETE: return FRIdentifier(@"Delete");
      case MENU_ID_SELECT_ALL: return FRIdentifier(@"SelectAll");
      default: return nil;
    }
  }

  // A web tab's request for a new window, to the delegate on the next
  // main-queue turn (never inside this CEF callback). A URL the tab may not
  // load, or none at all, goes nowhere.
  void RequestTabPopup(const CefString &target_url, bool user_gesture) {
    NSURL *url = FRURL(target_url);
    if (!url || fused::TabMustBlockURL(target_url.ToString())) return;
    FRChromiumView *view = view_;
    BOOL gesture = user_gesture;
    dispatch_async(dispatch_get_main_queue(), ^{
      [view requestTabPopupWithURL:url userGesture:gesture];
    });
  }

  // Where a web tab saves a download its delegate did not place: the
  // view's downloads folder (created when missing), under the suggested
  // name made safe, `name (1).ext`, `name (2).ext` … when the name is
  // taken on disk or by a download still running. nil when there is no
  // folder or no free name.
  NSString *_Nullable TabDownloadPath(NSString *suggested) {
    NSString *dir = view_.downloadsPath;
    if (!dir.length) return nil;
    NSFileManager *fm = [NSFileManager defaultManager];
    if (![fm createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:nil]) {
      return nil;
    }
    NSString *name = [[suggested lastPathComponent]
        stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    name = [[name stringByReplacingOccurrencesOfString:@":" withString:@"_"]
        stringByReplacingOccurrencesOfString:@"/" withString:@"_"];
    while ([name hasPrefix:@"."]) name = [name substringFromIndex:1];
    if (!name.length) name = @"download";
    NSString *stem = name.stringByDeletingPathExtension;
    NSString *ext = name.pathExtension;
    for (int i = 0; i < 10000; ++i) {
      NSString *file = name;
      if (i > 0) {
        file = [NSString stringWithFormat:@"%@ (%d)", stem, i];
        if (ext.length) file = [file stringByAppendingPathExtension:ext];
      }
      NSString *path = [dir stringByAppendingPathComponent:file];
      if ([fm fileExistsAtPath:path]) continue;
      bool reserved = false;
      for (const auto &entry : download_paths_) {
        if (entry.second == path.UTF8String) {
          reserved = true;
          break;
        }
      }
      if (!reserved) return path;
    }
    return nil;
  }

  static void CopyString(NSString *s) {
    NSPasteboard *pb = [NSPasteboard generalPasteboard];
    [pb clearContents];
    [pb setString:s forType:NSPasteboardTypeString];
  }

  FRChromiumView *__weak view_;
  bool closing_requested_ = false;
  // A web tab view's client (set_web_tab): tab policy, popups as URLs, no
  // script messages, its own close.
  bool web_tab_ = false;
  // Weak: a popup that was created and closed normally leaves a dead entry
  // behind, read only on abort (ids are unique per opener).
  std::map<int, __weak FRChromiumView *> pending_popups_;
  // Download id -> the path the delegate chose (and reserved) for it in
  // OnBeforeDownload; reported back once the download ends so the delegate
  // can give that exact name back.
  std::map<uint32_t, std::string> download_paths_;

  IMPLEMENT_REFCOUNTING(FRClient);
  DISALLOW_COPY_AND_ASSIGN(FRClient);
};

}  // namespace

// ---- FRChromiumView ------------------------------------------------------------------

@implementation FRChromiumView {
  FRChromiumEngine *_engine;
  CefRefPtr<FRClient> _client;
  CefRefPtr<CefBrowser> _browser;
  NSURL *_placeholderBase;   // reported as URL while a loadHTMLString page shows
  NSString *_placeholderURL; // the data: URL carrying it
  NSURLRequest *_pendingRequest;  // a load asked for before the browser exists
  BOOL _creating;
  BOOL _closing;
  BOOL _closeWhenCreated;  // closeBrowser before OnAfterCreated
  id _fullscreenObserver;
  id _occlusionObserver;
  BOOL _occluded;  // what the page was last told (syncOcclusion)
  // Pointer lock (see "pointer lock" below): the frame holding it, nil = none.
  CefRefPtr<CefFrame> _lockFrame;
  id _lockMonitor;
  NSArray *_lockObservers;
  CGFloat _lockDX, _lockDY;  // movement not yet sent
  BOOL _lockFlushQueued;
  // Live-resize sync (see "live resize" below): the page's last report in
  // device pixels, whether this document reports at all, and this drag's
  // consecutive timeouts.
  double _ackPixelWidth, _ackPixelHeight, _ackScale;
  BOOL _ackArmed;
  int _resizeMisses;
  NSArray *_fullscreenTransitionObservers;
  BOOL _fullscreenTransition;  // AppKit's full-screen animation is running
  NSUInteger _fullscreenTransitionGen;  // which transition a fallback belongs to
  // RESIZE_LOG without the wait: the size change still unanswered, and when.
  NSSize _loggedSize;
  CFTimeInterval _loggedAt;
  // callDevToolsMethod: the observer's registration (made on first use), the
  // next message id, and the handlers still waiting, by id.
  CefRefPtr<CefRegistration> _devToolsRegistration;
  int _devToolsNextId;
  NSMutableDictionary<NSNumber *, id> *_devToolsHandlers;
  // Web tab mode (initWithFrame:engine:profilePath:downloadsPath:): the
  // profile's request context while this view holds it, and the user-agent
  // step between the browser's creation on about:blank and its first URL.
  BOOL _webTab;
  NSString *_profilePath;
  NSString *_downloadsPath;
  CefRefPtr<CefRequestContext> _requestContext;
  BOOL _tabPreparing;
  BOOL _tabUserAgentStarted;
  NSUInteger _tabPrepareGen;
  NSString *_tabUserAgentOverride;  // what was applied, re-sent after a detach
  BOOL _teardownScheduled;
}

@synthesize URL = _URL;
@synthesize title = _title;

- (instancetype)initWithFrame:(NSRect)frame engine:(FRChromiumEngine *)engine {
  if ((self = [super initWithFrame:frame])) {
    _engine = engine;
    _title = @"";
    _drawsBackground = YES;
    _client = new FRClient(self);
    self.autoresizesSubviews = YES;
    self.wantsLayer = YES;
    [engine registerView:self];
    // The user leaving macOS full screen with the window button: the page
    // is told to leave its own (Esc would have done both).
    __weak FRChromiumView *weakSelf = self;
    _fullscreenObserver = [[NSNotificationCenter defaultCenter]
        addObserverForName:NSWindowDidExitFullScreenNotification
                    object:nil
                     queue:nil
                usingBlock:^(NSNotification *note) {
      FRChromiumView *me = weakSelf;
      if (me && me->_browser && note.object == me.window) {
        me->_browser->GetHost()->ExitFullscreen(true);
      }
    }];
    // AppKit's full-screen animation resizes the window in live resize too:
    // no waiting there (Chromium's own sync skips it as well, crbug 875707).
    NSMutableArray *transition = [NSMutableArray array];
    for (NSString *name in @[ NSWindowWillEnterFullScreenNotification,
                              NSWindowWillExitFullScreenNotification ]) {
      [transition addObject:[[NSNotificationCenter defaultCenter]
          addObserverForName:name object:nil queue:nil usingBlock:^(NSNotification *note) {
        FRChromiumView *me = weakSelf;
        if (!me || note.object != me.window) return;
        me->_fullscreenTransition = YES;
        // A transition that fails posts no Did… notification: never stay
        // stuck. Only THIS transition's flag, though — a later one's stays.
        NSUInteger gen = ++me->_fullscreenTransitionGen;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
          FRChromiumView *later = weakSelf;
          if (later && later->_fullscreenTransitionGen == gen) later->_fullscreenTransition = NO;
        });
      }]];
    }
    for (NSString *name in @[ NSWindowDidEnterFullScreenNotification,
                              NSWindowDidExitFullScreenNotification ]) {
      [transition addObject:[[NSNotificationCenter defaultCenter]
          addObserverForName:name object:nil queue:nil usingBlock:^(NSNotification *note) {
        FRChromiumView *me = weakSelf;
        if (me && note.object == me.window) me->_fullscreenTransition = NO;
      }]];
    }
    _fullscreenTransitionObservers = transition;
    // The window going out of sight (covered, minimised, another Space) or
    // back: the page pauses its CSS loops meanwhile (syncOcclusion).
    _occlusionObserver = [[NSNotificationCenter defaultCenter]
        addObserverForName:NSWindowDidChangeOcclusionStateNotification
                    object:nil
                     queue:nil
                usingBlock:^(NSNotification *note) {
      FRChromiumView *me = weakSelf;
      if (me && note.object == me.window) [me syncOcclusion];
    }];
  }
  return self;
}

- (nullable instancetype)initWithFrame:(NSRect)frame
                                engine:(FRChromiumEngine *)engine
                           profilePath:(NSString *)profilePath
                         downloadsPath:(NSString *)downloadsPath {
  NSString *profile = [engine validProfilePath:profilePath];
  if (!profile || ![downloadsPath isKindOfClass:[NSString class]] || !downloadsPath.isAbsolutePath) {
    return nil;
  }
  CefRefPtr<CefRequestContext> context = [engine acquireRequestContextForProfilePath:profile];
  if (!context) return nil;
  if ((self = [self initWithFrame:frame engine:engine])) {
    _webTab = YES;
    _profilePath = profile;
    _downloadsPath = downloadsPath.stringByStandardizingPath;
    _requestContext = context;
    _client->set_web_tab();
  } else {
    [engine releaseRequestContextForProfilePath:profile];
  }
  return self;
}

- (BOOL)isWebTab {
  return _webTab;
}

- (nullable NSString *)profilePath {
  return _profilePath;
}

- (nullable NSString *)downloadsPath {
  return _downloadsPath;
}

/// Let go of the profile's request context, once (browser closed, or the
/// view going without one).
- (void)releaseProfileContext {
  if (!_requestContext) return;
  _requestContext = nullptr;
  [_engine releaseRequestContextForProfilePath:_profilePath];
}

- (void)dealloc {
  [self endPointerLock];
  [self failDevToolsCalls];
  [self releaseProfileContext];
  if (_fullscreenObserver) [[NSNotificationCenter defaultCenter] removeObserver:_fullscreenObserver];
  if (_occlusionObserver) [[NSNotificationCenter defaultCenter] removeObserver:_occlusionObserver];
  for (id o in _fullscreenTransitionObservers) [[NSNotificationCenter defaultCenter] removeObserver:o];
  [_engine unregisterView:self];
}

// ---- a covered window pauses the page's CSS loops ----
//
// `disable-backgrounding-occluded-windows` (FRCefApp.cc) keeps a covered
// window rendering so Mission Control shows its last frame, and with it every
// infinite CSS animation on the page keeps ticking (WKWebView throttles such a
// window itself). The page cannot see occlusion — Chromium still reports it
// visible — so the view tells it: `data-fused-occluded` on the root element,
// which the shell's base.css answers with `animation-play-state: paused`.
// Nothing else changes: the window still composites, its frame stays live.

/// YES when this view's window is out of sight: fully covered, minimised or on another Space.
- (BOOL)windowOccluded {
  NSWindow *w = self.window;
  return w != nil && !(w.occlusionState & NSWindowOcclusionStateVisible);
}

/// Tell the page when its window's visibility changed since the last time it was told.
- (void)syncOcclusion {
  // A web tab's page is somebody else's document: never touched (and its
  // view spends hidden time in an off-screen window anyway).
  if (_webTab) return;
  BOOL occluded = [self windowOccluded];
  if (occluded == _occluded) return;
  _occluded = occluded;
  [self tellPageOccluded:occluded];
}

/// A main-frame document finished loading: re-tell it if the window is hidden.
- (void)mainFrameLoaded {
  // A web tab's about:blank is ready for its user-agent step.
  if (_webTab) {
    [self startWebTabUserAgent];
    return;
  }
  // A new document starts without the attribute, so only a hidden window
  // has anything to say to it.
  if (_occluded) [self tellPageOccluded:YES];
}

/// Set or clear `data-fused-occluded` on the current document's root element.
- (void)tellPageOccluded:(BOOL)occluded {
  if (!_browser) return;  // mainFrameLoaded tells the first document
  CefRefPtr<CefFrame> frame = _browser->GetMainFrame();
  if (!frame) return;
  NSString *js = [NSString stringWithFormat:
      @"document.documentElement&&document.documentElement.toggleAttribute('data-fused-occluded',%@)",
      occluded ? @"true" : @"false"];
  frame->ExecuteJavaScript(js.UTF8String, frame->GetURL(), 0);
}

- (BOOL)isFlipped {
  return YES;  // CEF's browser view expects a top-left origin parent
}

- (CefRefPtr<CefClient>)client {
  return _client;
}

- (FRChromiumEngine *)engine {
  return _engine;
}

- (BOOL)hasBrowser {
  return _browser != nullptr;
}

+ (BOOL)automaticallyNotifiesObserversOfURL {
  return NO;
}

- (void)setURL:(nullable NSURL *)url {
  [self willChangeValueForKey:@"URL"];
  _URL = url;
  [self didChangeValueForKey:@"URL"];
}

- (void)setDrawsBackground:(BOOL)draws {
  // Accepted for WKWebView parity. A windowed Chromium browser is always
  // opaque, so "no background" means "the window's own colour" here: the
  // browser's first frame then matches the theme instead of flashing white.
  _drawsBackground = draws;
  self.layer.backgroundColor = draws ? NSColor.windowBackgroundColor.CGColor : NSColor.clearColor.CGColor;
}

- (cef_color_t)backgroundCefColor {
  NSColor *c = self.window.backgroundColor ?: NSColor.windowBackgroundColor;
  c = [c colorUsingColorSpace:NSColorSpace.sRGBColorSpace] ?: c;
  CGFloat r = 0, g = 0, b = 0, a = 1;
  @try {
    [c getRed:&r green:&g blue:&b alpha:&a];
  } @catch (NSException *e) {
    r = g = b = 0.07;  // the dark `--bg`; a mismatch costs one frame's tint
  }
  return CefColorSetARGB(255, (int)(r * 255), (int)(g * 255), (int)(b * 255));
}

// ---- browser lifecycle ----

- (CefRefPtr<CefDictionaryValue>)extraInfo {
  return _webTab ? FRClient::WebTabExtraInfo() : FRClient::ExtraInfo(_engine);
}

- (void)createBrowserWithURL:(NSString *)url {
  if (_webTab && !_requestContext) {
    // Its profile is gone (engine shut down): a web tab never falls back
    // to the global context (nullptr below).
    _creating = NO;
    _closing = YES;
    return;
  }
  CefWindowInfo info;
  NSRect b = self.bounds;
  info.SetAsChild((__bridge void *)self, CefRect(0, 0, (int)NSWidth(b), (int)NSHeight(b)));
  CefBrowserSettings settings;
  settings.background_color = [self backgroundCefColor];
  // Asynchronous: OnAfterCreated hands the browser back (browserCreated:).
  // Never CreateBrowserSync: on a fresh request context it crashed the
  // browser process (the profile spike); the asynchronous call waits for
  // the context to initialise. A shell view passes nullptr, the global
  // context; a web tab its profile's, never the global one.
  CefBrowserHost::CreateBrowser(info, _client, url.UTF8String, settings, [self extraInfo],
                                _webTab ? _requestContext : nullptr);
}

- (void)browserCreated:(CefRefPtr<CefBrowser>)browser {
  _browser = browser;
  _creating = NO;
  [self layoutBrowserView];
  if (_closeWhenCreated) {
    // closeBrowser ran before the browser existed (a window closed during
    // the ~100 ms of creation): close it now, or its renderer would live on
    // in a detached view.
    _closeWhenCreated = NO;
    [self closeBrowser];
    return;
  }
  if (_webTab) {
    // Born on about:blank (loadRequest:); the first URL waits for the
    // user-agent override, which starts once about:blank has loaded.
    [self beginWebTabPreparation];
    return;
  }
  [self focusBrowserView];
  if (_pendingRequest) {
    NSURLRequest *req = _pendingRequest;
    _pendingRequest = nil;
    [self loadRequest:req];
  }
}

- (void)browserClosed {
  [self endPointerLock];
  _browser = nullptr;
  _closing = YES;
  _tabPreparing = NO;
  [self failDevToolsCalls];
  // The browser no longer uses the profile: the last view to let go drops
  // the request context, and CEF closes the profile's files.
  [self releaseProfileContext];
  [_engine unregisterView:self];
}

- (void)popupCreationStarted {
  _creating = YES;
}

- (void)popupAborted {
  _creating = NO;
  _closing = YES;
  id<FRChromiumViewDelegate> d = self.delegate;
  if ([d respondsToSelector:@selector(chromiumViewDidRequestClose:)]) {
    [d chromiumViewDidRequestClose:self];
  }
}

- (void)focusBrowserView {
  // Keyboard input and the Edit menu's copy:/paste: go to Chromium's own
  // view; this NSView is only its host. Not once closing: a web tab's
  // child view may already be torn down (scheduleBrowserViewTeardown).
  if (!_browser || _closing || !self.window) return;
  NSView *bv = (__bridge NSView *)_browser->GetHost()->GetWindowHandle();
  if (bv) [self.window makeFirstResponder:bv];
}

- (void)addressChanged:(const CefString &)url {
  NSString *s = FRString(url);
  if (_placeholderBase && _placeholderURL && [s isEqualToString:_placeholderURL]) {
    self.URL = _placeholderBase;
    return;
  }
  _placeholderBase = nil;
  _placeholderURL = nil;
  self.URL = FRURL(url);
}

- (void)layoutBrowserView {
  if (!_browser || _closing) return;
  NSView *bv = (__bridge NSView *)_browser->GetHost()->GetWindowHandle();
  if (bv) {
    bv.frame = self.bounds;
    bv.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
  }
  [self stillChromiumLayers];
}

// ---- no implicit animation on Chromium's layers ----
//
// An Alloy browser in a plain NSView draws through its own compositor, whose
// output Chromium hangs under the web view's layer as bare CALayers
// (ui::DisplayCALayerTree: a flipped container that autoresizes with the view,
// holding the CALayerHost of the GPU process's content). A bare layer has no
// view as its delegate, so Core Animation gives every bounds/position change
// its implicit 0.25 s animation: each resize step the container glided to the
// new size instead of snapping, and the page visibly chased the window edge,
// over- and undershooting through a drag and still settling after the mouse
// stopped. (In Chrome the page draws into the window's views compositor
// instead, so this tree never exists there.) Every such layer gets a no-op
// action for the geometry keys, re-applied on each layout because Chromium
// swaps the CALayerHost when its CAContext changes.

static BOOL FREnvFlag(const char *name, BOOL fallback);

static NSDictionary<NSString *, id<CAAction>> *FRNoGeometryActions(void) {
  static NSDictionary *actions = @{
    @"bounds" : [NSNull null],
    @"position" : [NSNull null],
    @"frame" : [NSNull null],
    @"anchorPoint" : [NSNull null],
    @"transform" : [NSNull null],
    @"sublayerTransform" : [NSNull null],
    @"contents" : [NSNull null],
    @"contentsScale" : [NSNull null],
    @"sublayers" : [NSNull null],
    @"onOrderIn" : [NSNull null],
    @"onOrderOut" : [NSNull null],
  };
  return actions;
}

static void FRStillLayers(CALayer *layer, int depth, BOOL log) {
  for (CALayer *sub in layer.sublayers) {
    BOOL viewBacked = [sub.delegate isKindOfClass:[NSView class]];
    if (log) {
      NSLog(@"FRChromiumView layer %*s%@ %@ delegate=%@ autoresize=0x%x actions=%@", depth * 2, "",
            NSStringFromClass([sub class]), NSStringFromRect(NSRectFromCGRect(sub.frame)),
            sub.delegate ? NSStringFromClass([(NSObject *)sub.delegate class]) : @"nil",
            sub.autoresizingMask, sub.actions ? @"set" : @"default");
    }
    // A view's own layer already answers NSNull through its view.
    if (!viewBacked && sub.actions != FRNoGeometryActions()) sub.actions = FRNoGeometryActions();
    if (depth < 8) FRStillLayers(sub, depth + 1, log);
  }
}

- (void)stillChromiumLayers {
  static BOOL loggedTree = NO;
  // Logged once, during the first drag: by then the tree holds the content.
  BOOL log = !loggedTree && _browser && self.inLiveResize &&
             FREnvFlag("FUSED_RENDER_CHROMIUM_RESIZE_LOG", NO);
  if (log) loggedTree = YES;
  FRStillLayers(self.layer, 0, log);
}

- (void)setFrameSize:(NSSize)newSize {
  NSSize oldSize = self.frame.size;
  [super setFrameSize:newSize];
  [self layoutBrowserView];
  if (_browser) _browser->GetHost()->NotifyMoveOrResizeStarted();
  if (!NSEqualSizes(oldSize, newSize)) [self waitForFrameAtSize:newSize];
}

// ---- live resize ----
//
// The window's new frame commits at the end of this run-loop turn; the page's
// frame at the new size arrives from the renderer and GPU processes some
// frames later, so the content trailed the window edge through a whole drag,
// over the view's background. Chrome's windows (and WKWebView) hold the
// window's commit until the content has caught up; a browser in a plain
// NSView gets nothing of the kind from CEF (FRChromiumEngine pumpUntil:). So
// while the user drags the window's edge, each size change waits here,
// running CEF, for the page's report that it has drawn at that size
// (kResizeAck, FRCefApp.cc) — bounded, and only for a document that has
// reported before. A page too slow to answer twice running is left to catch
// up on its own for the rest of the drag: the drag must never stall.
// FUSED_RENDER_CHROMIUM_RESIZE_SYNC=0 turns the wait off;
// FUSED_RENDER_CHROMIUM_RESIZE_LOG=1 logs each wait (with the wait off, how
// long the page took to draw each size anyway).
//
// The pump runs whatever CEF has queued, inside setFrameSize: — a delegate
// callback included (a JS alert's modal, a page closing its window). The
// view survives it (the wait holds a strong reference and re-checks its
// browser), and a close ends the wait at once.

// Chrome's own bound (NativeWidgetNSWindowBridge's kUIPaintTimeout). At
// 100 ms a heavy page (the shell's Home redraws a resize in 45–95 ms) timed
// out every few dozen steps, and each timeout let the window commit ahead of
// the content: a visible lurch.
static const double kResizeWaitMs = 500;
static const int kResizeMaxMisses = 2;

static BOOL FREnvFlag(const char *name, BOOL fallback) {
  const char *v = getenv(name);
  if (!v || !*v) return fallback;
  return !(strcmp(v, "0") == 0 || strcasecmp(v, "false") == 0 || strcasecmp(v, "off") == 0);
}

static BOOL FRResizeLog(void) {
  static BOOL log = FREnvFlag("FUSED_RENDER_CHROMIUM_RESIZE_LOG", NO);
  return log;
}

- (void)resizeAckWidth:(double)w height:(double)h scale:(double)dpr {
  if (FRResizeLog() && !_ackArmed) {
    NSLog(@"FRChromiumView resize ack armed: page reports %.0fx%.0f @%.2fx", w, h, dpr);
  }
  _ackPixelWidth = w * dpr;
  _ackPixelHeight = h * dpr;
  _ackScale = dpr;
  _ackArmed = YES;
  // With the wait off, how long the page took anyway: the baseline.
  if (_loggedAt > 0 && self.window &&
      [self pageMatchesSize:_loggedSize backing:self.window.backingScaleFactor ?: 1]) {
    NSLog(@"FRChromiumView resize %.0fx%.0f: drawn after %.1f ms (no wait)",
          _loggedSize.width, _loggedSize.height, (CACurrentMediaTime() - _loggedAt) * 1000.0);
    _loggedAt = 0;
  }
}

- (void)resetResizeAck {
  _ackArmed = NO;
}

- (void)viewWillStartLiveResize {
  [super viewWillStartLiveResize];
  _resizeMisses = 0;
}

- (void)viewDidEndLiveResize {
  [super viewDidEndLiveResize];
  _resizeMisses = 0;
}

/// Has the page reported a frame at this view size? Device pixels, so page
/// zoom cancels out; the slack covers innerWidth's rounding at that zoom.
- (BOOL)pageMatchesSize:(NSSize)size backing:(CGFloat)backing {
  double slack = ceil(MAX(_ackScale, backing)) + 1;
  return fabs(_ackPixelWidth - size.width * backing) <= slack &&
         fabs(_ackPixelHeight - size.height * backing) <= slack;
}

- (void)waitForFrameAtSize:(NSSize)size {
  static BOOL enabled = FREnvFlag("FUSED_RENDER_CHROMIUM_RESIZE_SYNC", YES);
  BOOL log = FRResizeLog();
  if (!_browser || !self.inLiveResize || _fullscreenTransition) return;
  if (!enabled) {
    if (log) {
      _loggedSize = size;
      _loggedAt = CACurrentMediaTime();
    }
    return;
  }
  if (!_ackArmed) {
    if (log) NSLog(@"FRChromiumView resize %.0fx%.0f: page not armed, no wait", size.width, size.height);
    return;
  }
  if (_resizeMisses >= kResizeMaxMisses) return;
  NSWindow *window = self.window;
  if (!window.visible || [self windowOccluded] || self.isHiddenOrHasHiddenAncestor) return;
  if (size.width < 1 || size.height < 1) return;
  if (_engine.isPumping) return;  // a resize from inside CEF's own work: never nest
  CGFloat backing = window.backingScaleFactor ?: 1;
  if ([self pageMatchesSize:size backing:backing]) return;
  // The pump below can run anything CEF has queued, a close included: keep
  // this view alive through it and re-check what it reads.
  FRChromiumView *me = self;
  CFTimeInterval start = CACurrentMediaTime();
  BOOL ok = [_engine pumpUntil:^BOOL {
    return !me->_browser || !me->_ackArmed || [me pageMatchesSize:size backing:backing];
  } timeoutMilliseconds:kResizeWaitMs];
  if (ok) {
    _resizeMisses = 0;
  } else {
    _resizeMisses++;
  }
  if (log) {
    NSLog(@"FRChromiumView resize %.0fx%.0f: %s after %.1f ms", size.width, size.height,
          ok ? "drawn" : "timed out", (CACurrentMediaTime() - start) * 1000.0);
  }
}

// ---- moving between windows (web tabs) ----
//
// A web tab's view lives in a hidden host window while no tab shows it and
// is moved into a visible window's view hierarchy (and back) as the user
// switches tabs. Leaving a window is never a close: the browser, its
// renderer and its page stay, and nothing here closes or recreates them.
// What a move does:
//   - before: a pointer lock (bound to the old window) ends, and a tab that
//     held keyboard focus gives it up (Chromium hears a blur; the old window
//     gets its own first responder back) instead of leaving a responder
//     behind in a window it no longer belongs to;
//   - after: Chromium's child view is re-fitted to this view. A windowed
//     browser on macOS needs no other notice: WasHidden / WasResized /
//     NotifyScreenInfoChanged are windowless-only in CEF and
//     NotifyMoveOrResizeStarted is Windows/Linux-only (cef_browser.h);
//     Chromium's own NSView follows the window change (backing scale,
//     display, occlusion) as it does when Chrome moves a tab to another
//     window.
// A shell view keeps its old behaviour: it takes focus in its new window
// and tells the page about occlusion. A web tab takes focus only when
// clicked or asked (focusWebContent). UNPROVEN: nothing in this repository
// has moved a live CEF view between windows yet (the canvas layout picture
// only ever uses the hidden half).

- (void)viewWillMoveToWindow:(nullable NSWindow *)newWindow {
  NSWindow *old = self.window;
  if (old && newWindow != old) {
    [self endPointerLock];
    if (_webTab) {
      NSResponder *responder = old.firstResponder;
      if ([responder isKindOfClass:[NSView class]] && [(NSView *)responder isDescendantOf:self]) {
        [old makeFirstResponder:nil];
      }
      if (_browser && !_closing) _browser->GetHost()->SetFocus(false);
    }
  }
  [super viewWillMoveToWindow:newWindow];
}

- (void)viewDidMoveToWindow {
  [super viewDidMoveToWindow];
  [self layoutBrowserView];
  if (!_webTab) {
    [self focusBrowserView];
    [self syncOcclusion];
  }
  if (!self.window) [self endPointerLock];
}

- (void)focusWebContent {
  [self focusBrowserView];
  if (_browser && !_closing && self.window) _browser->GetHost()->SetFocus(true);
}

// ---- WKWebView-shaped API ----

- (void)loadRequest:(NSURLRequest *)request {
  NSString *url = request.URL.absoluteString ?: @"about:blank";
  _placeholderBase = nil;
  _placeholderURL = nil;
  if (_browser && _tabPreparing) {
    _pendingRequest = request;  // loads once the user agent is set
    return;
  }
  if (_browser) {
    _browser->GetMainFrame()->LoadURL(url.UTF8String);
    return;
  }
  if (_closing) return;
  // The browser is born on its first URL (CreateBrowser is asynchronous);
  // a second request before OnAfterCreated waits for it.
  if (_creating) {
    _pendingRequest = request;
    return;
  }
  _creating = YES;
  if (_webTab) {
    // A web tab's first request goes out only after its user-agent
    // override: the browser starts on about:blank and this URL waits.
    _pendingRequest = request;
    [self createBrowserWithURL:@"about:blank"];
    return;
  }
  [self createBrowserWithURL:url];
}

- (void)loadHTMLString:(NSString *)html baseURL:(nullable NSURL *)baseURL {
  // CEF has no LoadString since 97: a data: URL carries the page, and the
  // view reports `baseURL` as its URL while it shows (addressChanged:).
  NSData *data = [html dataUsingEncoding:NSUTF8StringEncoding];
  NSString *dataURL = [NSString stringWithFormat:@"data:text/html;base64,%@",
                       [data base64EncodedStringWithOptions:0]];
  [self loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:dataURL]]];
  _placeholderBase = baseURL;
  _placeholderURL = dataURL;
  if (baseURL) self.URL = baseURL;
}

- (void)reload {
  if (_browser) _browser->Reload();
}

- (void)goBack {
  if (_browser) _browser->GoBack();
}

- (void)goForward {
  if (_browser) _browser->GoForward();
}

- (void)stopLoading {
  if (_browser) _browser->StopLoad();
}

- (void)evaluateJavaScript:(NSString *)script
         completionHandler:(nullable void (^)(id _Nullable, NSError *_Nullable))handler {
  if (_browser) {
    _browser->GetMainFrame()->ExecuteJavaScript(script.UTF8String,
                                                _browser->GetMainFrame()->GetURL(), 0);
  }
  if (handler) handler(nil, nil);
}

// ---- DevTools methods ----

- (void)callDevToolsMethod:(NSString *)method
                paramsJSON:(nullable NSString *)paramsJSON
         completionHandler:(void (^)(NSString *_Nullable, NSString *_Nullable))handler {
  if (!_browser || _closing) {
    dispatch_async(dispatch_get_main_queue(), ^{
      handler(nil, @"no browser");
    });
    return;
  }
  CefRefPtr<CefDictionaryValue> params;
  if (paramsJSON.length) {
    CefRefPtr<CefValue> value = CefParseJSON(CefString(paramsJSON.UTF8String), JSON_PARSER_RFC);
    if (!value || value->GetType() != VTYPE_DICTIONARY) {
      dispatch_async(dispatch_get_main_queue(), ^{
        handler(nil, @"the params are not a JSON object");
      });
      return;
    }
    params = value->GetDictionary();
  }
  if (!_devToolsRegistration) {
    _devToolsRegistration =
        _browser->GetHost()->AddDevToolsMessageObserver(new FRDevToolsObserver(self));
  }
  if (!_devToolsHandlers) _devToolsHandlers = [NSMutableDictionary dictionary];
  // Our own ids, from high up: never one CEF assigns to a call made with 0.
  int messageId = 1000000 + (++_devToolsNextId);
  _devToolsHandlers[@(messageId)] = [handler copy];
  if (_browser->GetHost()->ExecuteDevToolsMethod(messageId, CefString(method.UTF8String),
                                                 params) == 0) {
    [_devToolsHandlers removeObjectForKey:@(messageId)];
    dispatch_async(dispatch_get_main_queue(), ^{
      handler(nil, @"the method could not be sent");
    });
  }
}

// Every handler runs on a later main-queue turn, never inside the CEF
// callback that answered it: a handler may close this view's browser.
- (void)devToolsResult:(int)messageId success:(BOOL)success json:(NSString *)json {
  void (^handler)(NSString *, NSString *) = _devToolsHandlers[@(messageId)];
  if (!handler) return;  // not ours, or already failed by a close
  [_devToolsHandlers removeObjectForKey:@(messageId)];
  NSString *error = success ? nil : (json.length ? json : @"the method failed");
  NSString *result = success ? json : nil;
  dispatch_async(dispatch_get_main_queue(), ^{
    handler(result, error);
  });
}

/// The browser is going (or the view): every call still waiting gets its
/// answer, "browser closed".
- (void)failDevToolsCalls {
  _devToolsRegistration = nullptr;
  [self failPendingDevToolsCalls:@"browser closed"];
}

/// Every call still waiting gets (nil, reason), on a later main-queue turn.
- (void)failPendingDevToolsCalls:(NSString *)reason {
  NSDictionary *waiting = _devToolsHandlers;
  _devToolsHandlers = nil;
  for (NSNumber *key in waiting) {
    void (^handler)(NSString *, NSString *) = waiting[key];
    dispatch_async(dispatch_get_main_queue(), ^{
      handler(nil, reason);
    });
  }
}

// One DevTools event (FRDevToolsObserver::OnDevToolsEvent), on a later
// main-queue turn: the same FIFO the results take, so a caller sees events
// and results in the order CEF reported them. Nothing is queued unless the
// delegate listens, and the delegate is asked again at delivery.
- (void)devToolsEvent:(NSString *)method json:(NSString *)json {
  __weak FRChromiumView *weakSelf = self;
  dispatch_async(dispatch_get_main_queue(), ^{
    FRChromiumView *me = weakSelf;
    if (!me) return;
    id<FRChromiumViewDelegate> d = me.delegate;
    if ([d respondsToSelector:@selector(chromiumView:didReceiveDevToolsEvent:paramsJSON:)]) {
      [d chromiumView:me didReceiveDevToolsEvent:method paramsJSON:json];
    }
  });
}

// CEF: "any method results that were pending before the agent became
// detached will not be delivered, and any active event subscriptions will
// be canceled". The waiting calls are answered now rather than never, the
// delegate hears it (to enable its domains again), and a web tab's
// user-agent override, which lived in that session, is sent again (the
// call attaches a new one). The observer's registration stays: it belongs
// to the browser, not to the agent's session.
- (void)devToolsAgentDetached {
  [self failPendingDevToolsCalls:@"devtools agent detached"];
  __weak FRChromiumView *weakSelf = self;
  dispatch_async(dispatch_get_main_queue(), ^{
    FRChromiumView *me = weakSelf;
    if (!me) return;
    id<FRChromiumViewDelegate> d = me.delegate;
    if ([d respondsToSelector:@selector(chromiumViewDevToolsAgentDidDetach:)]) {
      [d chromiumViewDevToolsAgentDidDetach:me];
    }
    if (me->_webTab && me->_tabUserAgentOverride && me->_browser && !me->_closing) {
      [me callDevToolsMethod:@"Emulation.setUserAgentOverride"
                  paramsJSON:me->_tabUserAgentOverride
           completionHandler:^(NSString *result, NSString *error) {
        if (error) NSLog(@"FRChromiumView: user agent override not re-applied: %@", error);
      }];
    }
  });
}

// ---- web tab: popups, and the user agent before the first navigation ----

- (void)requestTabPopupWithURL:(NSURL *)url userGesture:(BOOL)gesture {
  if (_closing) return;
  id<FRChromiumViewDelegate> d = self.delegate;
  if ([d respondsToSelector:@selector(chromiumView:didRequestPopupWithURL:userGesture:)]) {
    [d chromiumView:self didRequestPopupWithURL:url userGesture:gesture];
  }
}

// A web tab must not tell sites it is fused-render: the global user agent
// carries the app's marker (start…'s userAgentProduct), which the shell
// needs and which "embedded browser" checks may key on. CEF sets the user
// agent per process only (CefSettings.user_agent[_product]; no browser or
// request-context setting), so each tab overrides its own over DevTools,
// in the session CEF keeps per browser, before its first real request:
//   1. the browser is created on about:blank (loadRequest:) and its first
//      URL held back; the 3 s bound starts (beginWebTabPreparation);
//   2. once about:blank has loaded (mainFrameLoaded; a renderer-side call
//      made before its commit fails with "Inspected target navigated or
//      closed"), Runtime.evaluate reads navigator.userAgent;
//   3. Emulation.setUserAgentOverride with that user agent minus the
//      marker, plus the userAgentMetadata Chromium itself reports
//      (FRTabUserAgentMetadata): an override without metadata turns client
//      hints off, which no real Chrome does;
//   4. the first URL loads (finishWebTabPreparation).
// tabUserAgentOverrideJSON, when set, replaces 2-3's params. Any failure, or
// the bound, goes to 4 with the default user agent (marker included).
// Checked on Linux with CEF 156 (windowless): about:blank has
// navigator.userAgent but no navigator.userAgentData (not a secure context),
// hence the metadata is built here; built this way it matched, field for
// field, what the same build reported on a secure page before the override,
// and the override reached navigator, the User-Agent header and Sec-CH-UA.

/// What Chromium reports as navigator.userAgentData / Sec-CH-UA-* for this
/// build on this Mac: Chromium's brand list for a build without a Google
/// Chrome brand (the GREASE brand from the major version, as
/// components/embedder_support/user_agent_utils.cc derives it) and the
/// platform values Chromium reads. For Emulation.setUserAgentOverride.
static NSDictionary *FRTabUserAgentMetadata(void) {
  const int major = CHROME_VERSION_MAJOR;
  NSArray<NSString *> *chars = @[ @" ", @"(", @":", @"-", @".", @"/", @")", @";", @"=", @"?", @"_" ];
  NSArray<NSString *> *greaseVersions = @[ @"8", @"99", @"24" ];
  NSString *greaseBrand = [NSString stringWithFormat:@"Not%@A%@Brand", chars[major % chars.count],
                                                     chars[(major + 1) % chars.count]];
  NSString *greaseVersion = greaseVersions[major % greaseVersions.count];
  NSString *full = [NSString stringWithFormat:@"%d.%d.%d.%d", CHROME_VERSION_MAJOR, CHROME_VERSION_MINOR,
                                              CHROME_VERSION_BUILD, CHROME_VERSION_PATCH];
  NSDictionary *greaseShort = @{@"brand" : greaseBrand, @"version" : greaseVersion};
  NSDictionary *greaseFull = @{@"brand" : greaseBrand,
                               @"version" : [greaseVersion stringByAppendingString:@".0.0.0"]};
  NSDictionary *chromiumShort = @{@"brand" : @"Chromium", @"version" : [NSString stringWithFormat:@"%d", major]};
  NSDictionary *chromiumFull = @{@"brand" : @"Chromium", @"version" : full};
  // The GREASE brand sits at index major % 2 of the two.
  BOOL greaseFirst = (major % 2) == 0;
  NSArray *brands = greaseFirst ? @[ greaseShort, chromiumShort ] : @[ chromiumShort, greaseShort ];
  NSArray *fullList = greaseFirst ? @[ greaseFull, chromiumFull ] : @[ chromiumFull, greaseFull ];
  NSOperatingSystemVersion os = [NSProcessInfo processInfo].operatingSystemVersion;
#if defined(__aarch64__) || defined(__arm64__)
  NSString *arch = @"arm";
#else
  NSString *arch = @"x86";
#endif
  return @{
    @"brands" : brands,
    @"fullVersionList" : fullList,
    @"platform" : @"macOS",
    @"platformVersion" : [NSString stringWithFormat:@"%ld.%ld.%ld", (long)os.majorVersion,
                                                    (long)os.minorVersion, (long)os.patchVersion],
    @"architecture" : arch,
    @"model" : @"",
    @"mobile" : @NO,
    @"bitness" : @"64",
    @"wow64" : @NO,
    @"formFactors" : @[ @"Desktop" ],
  };
}

- (void)beginWebTabPreparation {
  _tabPreparing = YES;
  _tabUserAgentStarted = NO;
  NSUInteger gen = ++_tabPrepareGen;
  __weak FRChromiumView *weakSelf = self;
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
    FRChromiumView *me = weakSelf;
    if (me && me->_tabPreparing && me->_tabPrepareGen == gen) {
      NSLog(@"FRChromiumView: user agent override timed out; loading with the default");
      [me finishWebTabPreparation];
    }
  });
}

/// about:blank has loaded (mainFrameLoaded): steps 2-3.
- (void)startWebTabUserAgent {
  if (!_tabPreparing || _tabUserAgentStarted) return;
  _tabUserAgentStarted = YES;
  NSUInteger gen = _tabPrepareGen;
  NSString *configured = _engine.tabUserAgentOverrideJSON;
  if (configured.length) {
    [self applyTabUserAgentOverride:configured generation:gen];
    return;
  }
  __weak FRChromiumView *weakSelf = self;
  [self callDevToolsMethod:@"Runtime.evaluate"
                paramsJSON:@"{\"expression\":\"navigator.userAgent\",\"returnByValue\":true}"
         completionHandler:^(NSString *result, NSString *error) {
    FRChromiumView *me = weakSelf;
    if (!me || !me->_tabPreparing || me->_tabPrepareGen != gen) return;
    NSString *params = error ? nil : [me userAgentOverrideFromProbe:result];
    if (!params) {
      NSLog(@"FRChromiumView: no user agent override for this tab (%@)", error ?: @"no user agent read");
      [me finishWebTabPreparation];
      return;
    }
    [me applyTabUserAgentOverride:params generation:gen];
  }];
}

- (void)applyTabUserAgentOverride:(NSString *)params generation:(NSUInteger)gen {
  __weak FRChromiumView *weakSelf = self;
  [self callDevToolsMethod:@"Emulation.setUserAgentOverride"
                paramsJSON:params
         completionHandler:^(NSString *result, NSString *error) {
    FRChromiumView *me = weakSelf;
    if (!me) return;
    if (error) {
      NSLog(@"FRChromiumView: user agent override refused: %@", error);
    } else {
      me->_tabUserAgentOverride = params;
    }
    if (me->_tabPreparing && me->_tabPrepareGen == gen) [me finishWebTabPreparation];
  }];
}

/// Emulation.setUserAgentOverride params from the Runtime.evaluate result
/// of `navigator.userAgent`, or nil when it holds no string.
- (nullable NSString *)userAgentOverrideFromProbe:(NSString *)resultJSON {
  NSData *data = [resultJSON dataUsingEncoding:NSUTF8StringEncoding];
  NSDictionary *outer = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
  if (![outer isKindOfClass:[NSDictionary class]] || outer[@"exceptionDetails"]) return nil;
  NSDictionary *remote = outer[@"result"];
  if (![remote isKindOfClass:[NSDictionary class]] || ![remote[@"value"] isKindOfClass:[NSString class]]) {
    return nil;
  }
  // The marker sits after Chrome/<major> (start…): "… Chrome/156.0.0.0
  // FusedRender/1.2.3 Safari/537.36" loses " FusedRender/1.2.3".
  NSString *ua = remote[@"value"];
  NSString *product = [_engine userAgentProduct];
  if (product.length) {
    ua = [ua stringByReplacingOccurrencesOfString:[@" " stringByAppendingString:product] withString:@""];
  }
  if (!ua.length) return nil;
  NSDictionary *params = @{@"userAgent" : ua, @"userAgentMetadata" : FRTabUserAgentMetadata()};
  NSData *out = [NSJSONSerialization dataWithJSONObject:params options:0 error:nil];
  return out ? [[NSString alloc] initWithData:out encoding:NSUTF8StringEncoding] : nil;
}

- (void)finishWebTabPreparation {
  if (!_tabPreparing) return;
  _tabPreparing = NO;
  if (_pendingRequest) {
    NSURLRequest *req = _pendingRequest;
    _pendingRequest = nil;
    [self loadRequest:req];
  }
}

- (void)printPage {
  if (_browser) _browser->GetHost()->Print();
}

- (void)showDevTools {
  if (!_browser) return;
  CefWindowInfo info;
  CefBrowserSettings settings;
  _browser->GetHost()->ShowDevTools(info, new FRDevToolsClient(_engine), settings, CefPoint());
}

- (void)closeBrowser {
  if (_closing) return;
  if (!_browser) {
    if (_creating) _closeWhenCreated = YES;  // honoured in browserCreated:
    return;
  }
  _closing = YES;
  [self endPointerLock];
  _client->set_closing_requested();
  _browser->GetHost()->CloseBrowser(true);
  // A web tab does not wait for DoClose (which may not come again after a
  // window.close() already went through it): its child view goes now.
  if (_webTab) [self scheduleBrowserViewTeardown];
}

// A web tab's close: Chromium's child view (CEF's host view for this
// browser) is removed from this view on the next main-queue turn — never
// inside the CEF call that asked — and once released CEF destroys the
// browser (OnBeforeClose → browserClosed). The window around the tab is
// never asked to close. Idempotent.
- (void)scheduleBrowserViewTeardown {
  if (_teardownScheduled || !_browser) return;
  _teardownScheduled = YES;
  _closing = YES;
  NSView *bv = (__bridge NSView *)_browser->GetHost()->GetWindowHandle();
  if (!bv) return;
  dispatch_async(dispatch_get_main_queue(), ^{
    [bv removeFromSuperview];
  });
}

- (BOOL)acceptsFirstResponder {
  return NO;  // Chromium's view is the responder (focusBrowserView)
}

// ---- pointer lock ----
//
// CEF cannot grant `requestPointerLock()` to this kind of browser (FRCefApp.cc
// has the why and the page half). The view does what the lock means: the
// cursor is hidden and pinned in place, mouse movement is taken off the event
// stream and sent to the locked frame as deltas, and the lock ends the ways a
// browser's does — Esc, the window or the app losing focus, the document or
// the browser going away, or the page asking.

static FRChromiumView *__weak gPointerLockView;  // one cursor, so one lock

- (void)sendPointerLockState:(BOOL)locked toFrame:(CefRefPtr<CefFrame>)frame {
  if (!frame || !frame->IsValid()) return;
  CefRefPtr<CefProcessMessage> msg = CefProcessMessage::Create(fused::kPointerLockState);
  msg->GetArgumentList()->SetBool(0, locked);
  frame->SendProcessMessage(PID_RENDERER, msg);
}

- (BOOL)pointerLockHeldByFrame:(CefRefPtr<CefFrame>)frame {
  return _lockFrame && frame &&
         _lockFrame->GetIdentifier().ToString() == frame->GetIdentifier().ToString();
}

- (void)requestPointerLockForFrame:(CefRefPtr<CefFrame>)frame {
  if (_lockFrame) {
    [self sendPointerLockState:[self pointerLockHeldByFrame:frame] toFrame:frame];
    return;
  }
  NSWindow *window = self.window;
  if (_closing || !_browser || !window || !window.isKeyWindow || !NSApp.isActive) {
    [self sendPointerLockState:NO toFrame:frame];
    return;
  }
  [gPointerLockView endPointerLock];
  gPointerLockView = self;
  _lockFrame = frame;
  _lockDX = _lockDY = 0;

  // The cursor stays where it is, and clicks keep landing there. Taken from
  // the keyboard it may be anywhere, another app's window included: bring it
  // over the page first, or the first click would leave the window.
  NSPoint mouse = [self convertPoint:window.mouseLocationOutsideOfEventStream fromView:nil];
  if (!NSPointInRect(mouse, self.bounds)) {
    NSPoint mid = NSMakePoint(NSMidX(self.bounds), NSMidY(self.bounds));
    NSPoint onScreen = [window convertPointToScreen:[self convertPoint:mid toView:nil]];
    // Quartz counts down from the top of the primary display.
    CGFloat top = NSMaxY(NSScreen.screens.firstObject.frame);
    CGWarpMouseCursorPosition(CGPointMake(onScreen.x, top - onScreen.y));
  }
  CGAssociateMouseAndMouseCursorPosition(false);
  [NSCursor hide];

  __weak FRChromiumView *weakSelf = self;
  NSEventMask mask = NSEventMaskMouseMoved | NSEventMaskLeftMouseDragged |
                     NSEventMaskRightMouseDragged | NSEventMaskOtherMouseDragged |
                     NSEventMaskKeyDown;
  _lockMonitor = [NSEvent addLocalMonitorForEventsMatchingMask:mask
                                                       handler:^NSEvent *(NSEvent *event) {
    FRChromiumView *me = weakSelf;
    if (!me || !me->_lockFrame) return event;
    if (event.type == NSEventTypeKeyDown) {
      if (event.keyCode != 53) return event;
      // Esc lets go, and the page never sees the key (as in a browser).
      [me endPointerLock];
      return nil;
    }
    // The pinned cursor still reports how far the mouse went.
    [me pointerLockMovedByX:event.deltaX y:event.deltaY];
    return nil;
  }];
  void (^lost)(NSNotification *) = ^(NSNotification *note) {
    [weakSelf endPointerLock];
  };
  NSNotificationCenter *center = [NSNotificationCenter defaultCenter];
  _lockObservers = @[
    [center addObserverForName:NSWindowDidResignKeyNotification object:window queue:nil usingBlock:lost],
    [center addObserverForName:NSWindowWillCloseNotification object:window queue:nil usingBlock:lost],
    [center addObserverForName:NSApplicationDidResignActiveNotification object:nil queue:nil usingBlock:lost],
  ];
  [self sendPointerLockState:YES toFrame:frame];
}

- (void)releasePointerLockForFrame:(CefRefPtr<CefFrame>)frame {
  if ([self pointerLockHeldByFrame:frame]) [self endPointerLock];
}

// One message per run-loop turn, however many mouse events it carried.
- (void)pointerLockMovedByX:(CGFloat)dx y:(CGFloat)dy {
  _lockDX += dx;
  _lockDY += dy;
  if (_lockFlushQueued) return;
  _lockFlushQueued = YES;
  dispatch_async(dispatch_get_main_queue(), ^{
    self->_lockFlushQueued = NO;
    if (!self->_lockFrame) return;
    if (!self->_lockFrame->IsValid()) {  // the frame went away without a word
      [self endPointerLock];
      return;
    }
    CefRefPtr<CefProcessMessage> msg = CefProcessMessage::Create(fused::kPointerLockMove);
    CefRefPtr<CefListValue> list = msg->GetArgumentList();
    list->SetDouble(0, self->_lockDX);
    list->SetDouble(1, self->_lockDY);
    self->_lockDX = self->_lockDY = 0;
    self->_lockFrame->SendProcessMessage(PID_RENDERER, msg);
  });
}

- (void)endPointerLock {
  if (!_lockFrame) return;
  CefRefPtr<CefFrame> frame = _lockFrame;
  _lockFrame = nullptr;
  gPointerLockView = nil;  // holding the lock means this view was the one
  if (_lockMonitor) [NSEvent removeMonitor:_lockMonitor];
  _lockMonitor = nil;
  for (id observer in _lockObservers) {
    [[NSNotificationCenter defaultCenter] removeObserver:observer];
  }
  _lockObservers = nil;
  CGAssociateMouseAndMouseCursorPosition(true);
  [NSCursor unhide];
  [self sendPointerLockState:NO toFrame:frame];
}

@end
