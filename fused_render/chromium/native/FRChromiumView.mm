// FRChromiumView: one CEF browser inside an NSView, with a CefClient that
// turns Chromium's callbacks into FRChromiumViewDelegate questions.
#import "FRChromiumView.h"
#import "FRChromiumInternal.h"

#import <QuartzCore/QuartzCore.h>

#include <map>
#include <set>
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
#include "include/wrapper/cef_helpers.h"

#include "FRCefApp.h"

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
    if (message->GetName() == fused::kScreenPick) {
      CefRefPtr<CefListValue> a = message->GetArgumentList();
      if (frame) PickScreenSource(frame, a->GetInt(0), a->GetInt(1));
      return true;
    }
    if (message->GetName() == fused::kCameraState) {
      CefRefPtr<CefListValue> a = message->GetArgumentList();
      if (frame) {
        NoteCamera(frame->GetIdentifier().ToString() + "#" + std::to_string(a->GetInt(1)), a->GetBool(0));
      }
      return true;
    }
    if (message->GetName() == fused::kScreenState) {
      CefRefPtr<CefListValue> a = message->GetArgumentList();
      if (frame) {
        NoteSharing(frame->GetIdentifier().ToString() + "#" + std::to_string(a->GetInt(1)), a->GetBool(0));
      }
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
    // `window.open` and target=_blank both land here. The delegate decides
    // (a page of ours gets a window; an external URL goes to the browser;
    // anything else gets nothing) and hands back a view to host the popup.
    id<FRChromiumViewDelegate> d = delegate();
    if (![d respondsToSelector:@selector(chromiumView:createViewForPopupWithURL:)]) return true;
    FRChromiumView *popup = [d chromiumView:view_ createViewForPopupWithURL:FRURL(target_url)];
    if (!popup) return true;  // cancelled
    // CEF puts a popup in its opener's request context, whatever view hosts
    // it: a view made for another store would hold (and later let go of)
    // the wrong profile. Never the case with browser_views, which makes a
    // popup's view for its opener's profile (D1741 / SPEC BT-15).
    NSString *mine = [view_ profilePath], *theirs = popup.profilePath;
    if (!(mine == theirs || [mine isEqualToString:theirs])) {
      [popup popupAborted];
      return true;
    }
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
    // Two doors. `closeBrowser` (ours: the window is closing or has
    // closed): false lets CEF do its standard close — performClose: on
    // the top-level window if one is still there, a no-op otherwise, and
    // the browser is destroyed (OnBeforeClose follows). The page's own
    // `window.close()`: the delegate closes OUR window the way ⌘W does,
    // whose NSWindowWillClose notification destroys the browser — so true
    // here, or CEF would close the window a second time.
    if (closing_requested_) {
      FRChromiumView *view = view_;
      if (view && !view.window) {
        // A view in no window (a browser tab's, taken out of its window
        // before it closes): the standard close would send performClose:
        // to a window there is none of, and a windowed browser lives until
        // its own NSView is torn down — so it would outlive the tab, and
        // hold its profile's store (D1741). Tear that view down instead,
        // the "view hierarchy tear-down" CEF documents, on the next turn
        // (never inside this callback); OnBeforeClose follows.
        // Weak: a block that runs after the engine shut down must not be
        // what frees a CEF view.
        __weak FRChromiumView *weakView = view;
        dispatch_async(dispatch_get_main_queue(), ^{
          [weakView tearDownBrowserView];
        });
        return true;
      }
      return false;
    }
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
    if (![d respondsToSelector:sel]) return false;
    NSString *dest = [d chromiumView:view_
        destinationForDownloadWithSuggestedFilename:FRString(suggested_name)
                                                URL:FRURL(download_item->GetURL())];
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
    // A screen share (D1785): the person has just chosen its source
    // (PickScreenSource) and the frame's shim opens exactly that one, video
    // only — that one request is granted. Any other desktop request (a page
    // naming a source itself, or one that got past the shim) is refused:
    // CEF would capture the whole first display without asking anyone.
    const uint32_t desktop = CEF_MEDIA_PERMISSION_DESKTOP_VIDEO_CAPTURE |
                             CEF_MEDIA_PERMISSION_DESKTOP_AUDIO_CAPTURE;
    if (requested_permissions & desktop) {
      const bool ours = (requested_permissions == CEF_MEDIA_PERMISSION_DESKTOP_VIDEO_CAPTURE) &&
                        frame && TakeScreenGrant(frame->GetIdentifier().ToString());
      NSLog(@"FusedChromium: screen share request from %s -> %s",
            requesting_origin.ToString().c_str(), ours ? "grant (picked)" : "deny");
      callback->Continue(ours ? CEF_MEDIA_PERMISSION_DESKTOP_VIDEO_CAPTURE : CEF_MEDIA_PERMISSION_NONE);
      return true;
    }
    NSMutableArray<NSString *> *kinds = [NSMutableArray array];
    if (requested_permissions & CEF_MEDIA_PERMISSION_DEVICE_AUDIO_CAPTURE) [kinds addObject:@"microphone"];
    if (requested_permissions & CEF_MEDIA_PERMISSION_DEVICE_VIDEO_CAPTURE) [kinds addObject:@"camera"];
    if (kinds.count == 0) {
      callback->Continue(CEF_MEDIA_PERMISSION_NONE);
      return true;
    }
    // Asynchronous (D1750): the request waits for the reader's answer (and
    // the system's) instead of being refused while the question is asked.
    if (RequestLater(kinds, requesting_origin, ^(BOOL ok) {
          callback->Continue(ok ? requested_permissions : CEF_MEDIA_PERMISSION_NONE);
        })) {
      return true;
    }
    bool ok = true;
    for (NSString *kind in kinds) ok = ok && Allow(kind, requesting_origin);
    callback->Continue(ok ? requested_permissions : CEF_MEDIA_PERMISSION_NONE);
    return true;
  }

  // ---- screen sharing (D1785 / SPEC BT-30; the shim is in FRCefApp.cc) ----

  // A frame's getDisplayMedia: the delegate asks and picks; the answer goes
  // back to that frame, and a picked source opens one grant for it.
  void PickScreenSource(CefRefPtr<CefFrame> frame, int seq, int ctx) {
    id<FRChromiumViewDelegate> d = delegate();
    NSURL *origin = FRURL(frame->GetURL());
    const std::string frameId = frame->GetIdentifier().ToString();
    CefRefPtr<FRClient> self(this);  // the answer may come after the view closed
    __block BOOL done = NO;
    void (^answer)(NSString *, NSString *) = ^(NSString *source, NSString *error) {
      void (^run)(void) = ^{
        if (done) return;
        done = YES;
        if (source.length) {
          self->screen_grant_frame_ = frameId;
          self->screen_grant_until_ = CFAbsoluteTimeGetCurrent() + kScreenGrantSeconds;
        }
        if (!frame->IsValid()) return;  // its document went away meanwhile
        CefRefPtr<CefProcessMessage> msg = CefProcessMessage::Create(fused::kScreenPicked);
        CefRefPtr<CefListValue> list = msg->GetArgumentList();
        list->SetInt(0, seq);
        list->SetInt(1, ctx);
        list->SetString(2, source.length ? source.UTF8String : "");
        list->SetString(3, source.length ? "" : (error.length ? error.UTF8String : "NotAllowedError"));
        frame->SendProcessMessage(PID_RENDERER, msg);
      };
      if ([NSThread isMainThread]) run();
      else dispatch_async(dispatch_get_main_queue(), run);
    };
    if ([d respondsToSelector:@selector(chromiumView:pickScreenSourceForOrigin:completion:)]) {
      [d chromiumView:view_ pickScreenSourceForOrigin:origin completion:answer];
      return;
    }
    // An older delegate (the app's own windows): what the engine did before
    // there was a picker — the whole first display, when it grants "camera".
    answer(Allow(@"camera", frame->GetURL()) ? @"screen:-1:0" : nil, nil);
  }

  // The one desktop request a pick opened: same frame, within its time.
  bool TakeScreenGrant(const std::string &frameId) {
    const bool ok = !screen_grant_frame_.empty() && screen_grant_frame_ == frameId &&
                    CFAbsoluteTimeGetCurrent() <= screen_grant_until_;
    screen_grant_frame_.clear();
    return ok;
  }

  // `key`: the frame and the script context that holds (held) the share.
  void NoteSharing(const std::string &key, bool on) {
    const bool was = !sharing_frames_.empty();
    if (on) sharing_frames_.insert(key);
    else sharing_frames_.erase(key);
    ReportSharing(was);
  }

  // A context's camera tracks (D1788): the in-use marks tell the camera from
  // a share by this while the engine reports video access for either.
  void NoteCamera(const std::string &key, bool on) {
    const bool was = !camera_frames_.empty();
    if (on) camera_frames_.insert(key);
    else camera_frames_.erase(key);
    ReportCamera(was);
  }

  void ReportCamera(bool was) {
    const bool now = !camera_frames_.empty();
    if (was == now) return;
    id<FRChromiumViewDelegate> d = delegate();
    if ([d respondsToSelector:@selector(chromiumView:cameraTracksDidChange:)]) {
      [d chromiumView:view_ cameraTracksDidChange:now];
    }
  }

  void ReportSharing(bool was) {
    const bool now = !sharing_frames_.empty();
    if (was == now) return;
    id<FRChromiumViewDelegate> d = delegate();
    if ([d respondsToSelector:@selector(chromiumView:screenSharingDidChange:)]) {
      [d chromiumView:view_ screenSharingDidChange:now];
    }
  }

  // Every capture of the browser ended (camera, microphone, screen): no
  // share is left, whatever a shim last said.
  // Also what the tab's in-use marks show (D1788): the engine's own count
  // of live captures, never a page's word.
  void OnMediaAccessChange(CefRefPtr<CefBrowser> browser,
                           bool has_video_access,
                           bool has_audio_access) override {
    id<FRChromiumViewDelegate> d = delegate();
    if ([d respondsToSelector:@selector(chromiumView:mediaAccessDidChangeVideo:audio:)]) {
      [d chromiumView:view_ mediaAccessDidChangeVideo:has_video_access audio:has_audio_access];
    }
    if (has_video_access) return;
    const bool was = !sharing_frames_.empty();
    sharing_frames_.clear();
    ReportSharing(was);
    const bool camWas = !camera_frames_.empty();
    camera_frames_.clear();
    ReportCamera(camWas);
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
    if (RequestLater(@[ kind ], requesting_origin, ^(BOOL ok) {
          callback->Continue(ok ? CEF_PERMISSION_RESULT_ACCEPT : CEF_PERMISSION_RESULT_DENY);
        })) {
      return true;
    }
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
      model->AddItem(FR_MENU_OPEN_LINK, "Open Link in New Window");
      model->AddItem(FR_MENU_DOWNLOAD_LINK, "Download Linked File");
      model->AddItem(FR_MENU_COPY_LINK, "Copy Link");
    }
    if (is_image) {
      if (model->GetCount() > 0) model->AddSeparator();
      model->AddItem(FR_MENU_OPEN_IMAGE, "Open Image in New Window");
      model->AddItem(FR_MENU_DOWNLOAD_IMAGE, "Download Image");
      model->AddItem(FR_MENU_COPY_IMAGE_URL, "Copy Image Address");
    }
    if (is_media) {
      if (model->GetCount() > 0) model->AddSeparator();
      model->AddItem(FR_MENU_OPEN_MEDIA, "Open Media in New Window");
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

 private:
  FRNavigationPolicy Decide(FRNavigationAction *action) {
    id<FRChromiumViewDelegate> d = delegate();
    if (![d respondsToSelector:@selector(chromiumView:decidePolicyForNavigationAction:)]) {
      return FRNavigationPolicyAllow;
    }
    return [d chromiumView:view_ decidePolicyForNavigationAction:action];
  }

  // Hands the question to a delegate that answers later
  // (`chromiumView:requestPermissions:forOrigin:completion:`); false when
  // the delegate does not, and the caller answers now. `answer` runs once,
  // on the main thread: a second call, or one off the main thread, is
  // ignored or moved there.
  bool RequestLater(NSArray<NSString *> *kinds, const CefString &origin, void (^answer)(BOOL)) {
    id<FRChromiumViewDelegate> d = delegate();
    SEL sel = @selector(chromiumView:requestPermissions:forOrigin:completion:);
    if (![d respondsToSelector:sel]) return false;
    __block BOOL done = NO;
    void (^once)(BOOL) = [answer copy];
    [d chromiumView:view_
        requestPermissions:kinds
                 forOrigin:FRURL(origin)
                completion:^(BOOL ok) {
                  void (^run)(void) = ^{
                    if (done) return;
                    done = YES;
                    once(ok);
                  };
                  if ([NSThread isMainThread]) run();
                  else dispatch_async(dispatch_get_main_queue(), run);
                }];
    return true;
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

  static void CopyString(NSString *s) {
    NSPasteboard *pb = [NSPasteboard generalPasteboard];
    [pb clearContents];
    [pb setString:s forType:NSPasteboardTypeString];
  }

  FRChromiumView *__weak view_;
  bool closing_requested_ = false;
  // Weak: a popup that was created and closed normally leaves a dead entry
  // behind, read only on abort (ids are unique per opener).
  std::map<int, __weak FRChromiumView *> pending_popups_;
  // Download id -> the path the delegate chose (and reserved) for it in
  // OnBeforeDownload; reported back once the download ends so the delegate
  // can give that exact name back.
  std::map<uint32_t, std::string> download_paths_;
  // Screen sharing (D1785): the frame a pick just answered with a source,
  // granted its next desktop request until `screen_grant_until_`; and the
  // frame#context keys that hold a live share (the tab's mark while non-empty).
  static constexpr double kScreenGrantSeconds = 15.0;
  std::string screen_grant_frame_;
  CFAbsoluteTime screen_grant_until_ = 0;
  std::set<std::string> sharing_frames_;
  std::set<std::string> camera_frames_;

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
  // Browser profile (initWithFrame:engine:profilePath:): its store, and its
  // request context while this view holds it. nil / nullptr = global store.
  NSString *_profilePath;
  CefRefPtr<CefRequestContext> _requestContext;
  // Self, while CEF still has to parent a browser under this view (see
  // holdUntilCreated): nil otherwise.
  FRChromiumView *_creationHold;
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
                           profilePath:(nullable NSString *)profilePath {
  if (![profilePath isKindOfClass:[NSString class]] || !profilePath.length) {
    return [self initWithFrame:frame engine:engine];
  }
  NSString *store = [engine validProfilePath:profilePath];
  if (!store) return nil;
  CefRefPtr<CefRequestContext> context = [engine acquireRequestContextForProfilePath:store];
  if (!context) return nil;
  if ((self = [self initWithFrame:frame engine:engine])) {
    _profilePath = store;
    _requestContext = context;
  } else {
    [engine releaseRequestContextForProfilePath:store];
  }
  return self;
}

- (nullable NSString *)profilePath {
  return _profilePath;
}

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
  BOOL occluded = [self windowOccluded];
  if (occluded == _occluded) return;
  _occluded = occluded;
  [self tellPageOccluded:occluded];
}

/// A main-frame document finished loading: re-tell it if the window is hidden.
- (void)mainFrameLoaded {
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
  // A BROWSER TAB (a profile view, `_profilePath`) shows arbitrary web pages,
  // so its canvas is WHITE like every other browser — a page that sets no
  // background of its own (dark text on the default) must not read as dark text
  // on the app's dark window colour. The app's own windows keep the theme.
  _drawsBackground = draws;
  NSColor *base = _profilePath ? NSColor.whiteColor : NSColor.windowBackgroundColor;
  self.layer.backgroundColor = draws ? base.CGColor : NSColor.clearColor.CGColor;
}

- (cef_color_t)backgroundCefColor {
  // A browser tab's default canvas is white (see `setDrawsBackground`); only the
  // app's own windows follow the theme.
  if (_profilePath) return CefColorSetARGB(255, 255, 255, 255);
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

- (void)createBrowserWithURL:(NSString *)url {
  if (_profilePath && !_requestContext) {
    // Its profile's context is gone (closed, or the engine shut down): a
    // profile's view never falls back to the global store (nullptr below).
    _creating = NO;
    _closing = YES;
    return;
  }
  CefWindowInfo info;
  NSRect b = self.bounds;
  info.SetAsChild((__bridge void *)self, CefRect(0, 0, (int)NSWidth(b), (int)NSHeight(b)));
  CefBrowserSettings settings;
  settings.background_color = [self backgroundCefColor];
  // CEF keeps `self` from `info` as a raw pointer until it makes the host
  // window: this view must outlive that (holdUntilCreated).
  [self holdUntilCreated];
  // Asynchronous: OnAfterCreated hands the browser back (browserCreated:).
  // Never CreateBrowserSync: on a fresh request context it crashed the
  // browser process (#3018's spike); this call waits for the context to
  // initialise. nullptr = the global context (the app's own windows).
  if (!CefBrowserHost::CreateBrowser(info, _client, url.UTF8String, settings,
                                     FRClient::ExtraInfo(_engine), _requestContext)) {
    _creating = NO;
    _closing = YES;
    [self releaseCreationHold];
  }
}

// ---- the view outlives its browser's creation ----
//
// CefWindowInfo::SetAsChild hands CEF this view as a raw, unretained NSView,
// and creation is asynchronous (a posted task; on a fresh profile context,
// after the context initialises). A tab closed in that window is dropped by
// its owner at once: the view was freed, and CEF's CreateHostWindow then
// retained the dead parent view and the whole app died (EXC_BAD_ACCESS in
// Chromium's zombie guard, -[CrZombie forwardingTargetForSelector:], from
// CefBrowserPlatformDelegateNativeMac::CreateHostWindow — the 2026-12-22
// crash after a call's tabs were closed). So the view keeps itself alive
// from CreateBrowser / OnBeforePopup until the browser exists — and, for one
// closed before it existed, until that browser is gone again — or until
// its creation failed. A cycle by design, always broken by one of those.

- (void)holdUntilCreated {
  _creationHold = self;
}

- (void)releaseCreationHold {
  FRChromiumView *held = _creationHold;
  _creationHold = nil;
  if (!held) return;
  // Never the last release inside a CEF callback (it would free this view
  // and its CEF subview mid-callback): the next main-queue turn lets go.
  dispatch_async(dispatch_get_main_queue(), ^{
    (void)held;
  });
}

- (void)browserCreated:(CefRefPtr<CefBrowser>)browser {
  _browser = browser;
  _creating = NO;
  [self layoutBrowserView];
  if (_closeWhenCreated) {
    // closeBrowser ran before the browser existed (a window closed during
    // the ~100 ms of creation): close it now, or its renderer would live on
    // in a detached view. The hold stays until it is gone (browserClosed):
    // the close may tear this view's CEF subview down on a later turn.
    _closeWhenCreated = NO;
    [self closeBrowser];
    return;
  }
  [self releaseCreationHold];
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
  [self failDevToolsCalls];
  // The browser no longer uses its profile: the last view to let go drops
  // the request context, and Chromium closes the store's files.
  [self releaseProfileContext];
  [_engine unregisterView:self];
  [self releaseCreationHold];  // one closed before it existed: gone now
}

- (void)tearDownBrowserView {
  if (!_browser) return;
  // CEF's own view, our only subview from it: removing it frees it, and
  // its going destroys the browser (OnBeforeClose follows).
  NSView *host = (__bridge NSView *)_browser->GetHost()->GetWindowHandle();
  [host removeFromSuperview];
}

- (void)popupCreationStarted {
  _creating = YES;
  // OnBeforePopup handed CEF this view as the popup's raw parent.
  [self holdUntilCreated];
}

- (void)popupAborted {
  _creating = NO;
  _closing = YES;
  [self releaseProfileContext];
  id<FRChromiumViewDelegate> d = self.delegate;
  if ([d respondsToSelector:@selector(chromiumViewDidRequestClose:)]) {
    [d chromiumViewDidRequestClose:self];
  }
  [self releaseCreationHold];
}

- (void)focusBrowserView {
  // Keyboard input and the Edit menu's copy:/paste: go to Chromium's own
  // view; this NSView is only its host.
  if (!_browser || !self.window) return;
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
  if (!_browser) return;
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

- (void)viewDidMoveToWindow {
  [super viewDidMoveToWindow];
  [self layoutBrowserView];
  [self focusBrowserView];
  [self syncOcclusion];
  if (!self.window) [self endPointerLock];
}

// ---- WKWebView-shaped API ----

- (void)loadRequest:(NSURLRequest *)request {
  NSString *url = request.URL.absoluteString ?: @"about:blank";
  _placeholderBase = nil;
  _placeholderURL = nil;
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
  NSDictionary *waiting = _devToolsHandlers;
  _devToolsHandlers = nil;
  _devToolsRegistration = nullptr;
  for (NSNumber *key in waiting) {
    void (^handler)(NSString *, NSString *) = waiting[key];
    dispatch_async(dispatch_get_main_queue(), ^{
      handler(nil, @"browser closed");
    });
  }
}

- (void)zoomIn {
  if (_browser && !_closing && _browser->GetHost()->CanZoom(CEF_ZOOM_COMMAND_IN)) {
    _browser->GetHost()->Zoom(CEF_ZOOM_COMMAND_IN);
  }
}

- (void)zoomOut {
  if (_browser && !_closing && _browser->GetHost()->CanZoom(CEF_ZOOM_COMMAND_OUT)) {
    _browser->GetHost()->Zoom(CEF_ZOOM_COMMAND_OUT);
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
    if (_creating) {
      _closeWhenCreated = YES;  // honoured in browserCreated:
    } else {
      // Never had a browser: nothing will close, so the profile goes now
      // (a later loadRequest: then fails rather than use the global store).
      [self releaseProfileContext];
    }
    return;
  }
  _closing = YES;
  [self endPointerLock];
  _client->set_closing_requested();
  _browser->GetHost()->CloseBrowser(true);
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
