#include "FRCefApp.h"

#include <mach-o/dyld.h>

#include <cstdlib>
#include <cstring>
#include <map>

#include "include/base/cef_logging.h"
#include "include/cef_command_line.h"
#include "include/cef_process_message.h"
#include "include/cef_request_context.h"
#include "include/wrapper/cef_helpers.h"

namespace fused {

const char kHandlerNamesKey[] = "fused.scriptMessageHandlers";
const char kScriptMessage[] = "fused.scriptMessage";
const char kPointerLockRequest[] = "fused.pointerLock.request";
const char kPointerLockState[] = "fused.pointerLock.state";
const char kPointerLockMove[] = "fused.pointerLock.move";
const char kResizeAck[] = "fused.resize.ack";
const char kScreenPick[] = "fused.screen.pick";
const char kScreenPicked[] = "fused.screen.picked";
const char kCameraState[] = "fused.camera.state";
const char kScreenState[] = "fused.screen.state";

namespace {

// `postMessage` of one shim: sends [name, JSON.stringify(body)] to the
// browser process from the calling frame.
class PostMessageHandler : public CefV8Handler {
 public:
  explicit PostMessageHandler(std::string name) : name_(std::move(name)) {}

  bool Execute(const CefString& function,
               CefRefPtr<CefV8Value> object,
               const CefV8ValueList& arguments,
               CefRefPtr<CefV8Value>& retval,
               CefString& exception) override {
    CefRefPtr<CefV8Context> context = CefV8Context::GetCurrentContext();
    if (!context) return false;
    CefRefPtr<CefFrame> frame = context->GetFrame();
    if (!frame) return false;
    // Serialise in JS land: JSON.stringify handles every value a page would
    // post (WebKit accepts the same set, structured-clone aside).
    CefRefPtr<CefV8Value> global = context->GetGlobal();
    CefRefPtr<CefV8Value> json = global->GetValue("JSON");
    CefString body;
    if (json && json->IsObject() && !arguments.empty()) {
      CefRefPtr<CefV8Value> stringify = json->GetValue("stringify");
      if (stringify && stringify->IsFunction()) {
        CefV8ValueList args;
        args.push_back(arguments[0]);
        CefRefPtr<CefV8Value> out = stringify->ExecuteFunction(json, args);
        if (out && out->IsString()) body = out->GetStringValue();
      }
    }
    CefRefPtr<CefProcessMessage> msg = CefProcessMessage::Create(kScriptMessage);
    CefRefPtr<CefListValue> list = msg->GetArgumentList();
    list->SetString(0, name_);
    list->SetString(1, body);
    frame->SendProcessMessage(PID_BROWSER, msg);
    retval = CefV8Value::CreateUndefined();
    return true;
  }

 private:
  std::string name_;
  IMPLEMENT_REFCOUNTING(PostMessageHandler);
};

// ---- pointer lock -----------------------------------------------------------
//
// An Alloy-style browser never gets pointer lock from CEF: the browser host
// leaves WebContentsDelegate::RequestPointerLock at Chromium's default, which
// refuses every request, and CEF has no handler to grant it. A WKWebView
// window grants it (mac_window.py), so the engine provides the API itself.
// This shim replaces `requestPointerLock` / `exitPointerLock` /
// `pointerLockElement` in every frame; the view (FRChromiumView.mm) pins and
// hides the cursor and sends the mouse's movement, which the shim dispatches
// on the locked element as `pointermove` + `mousemove` carrying
// `movementX/Y`. Those events are synthetic (`isTrusted` is false). Button
// and wheel events are real; while locked they are re-aimed at the locked
// element, as a real lock does.
//
// Evaluates to `install(send)`, which returns `deliver(kind, a, b)`:
// deliver("state", locked) and deliver("move", dx, dy).
const char kPointerLockShim[] = R"JS((function (send) {
  'use strict';
  if (typeof Element === 'undefined' || typeof Document === 'undefined') return null;
  var locked = null;    // the element holding the lock
  var pending = null;   // { el, waiters } while the view has not answered
  var exiting = false;  // the page itself asked to let go
  var byTarget = false; // ...and so may lock again without a gesture
  var x = 0, y = 0, sx = 0, sy = 0, buttons = 0;
  var RETARGET = ['mousedown', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu',
                  'pointerdown', 'pointerup', 'wheel'];

  function fire(type) { document.dispatchEvent(new Event(type, { bubbles: true })); }
  function fail(waiters, name, message) {
    fire('pointerlockerror');
    waiters.forEach(function (w) { w.reject(new DOMException(message, name)); });
  }

  // Where the cursor was when the lock was taken: what a locked event reports.
  window.addEventListener('mousemove', function (e) {
    if (!e.isTrusted || locked) return;
    x = e.clientX; y = e.clientY; sx = e.screenX; sy = e.screenY;
  }, { capture: true, passive: true });

  // The cursor is pinned wherever it was, so a real button or wheel event
  // lands on whatever sits there: hand it to the locked element instead.
  function retarget(e) {
    if (!e.isTrusted || !locked) return;
    if (typeof e.buttons === 'number') buttons = e.buttons;
    if (e.target === locked) return;
    e.stopImmediatePropagation();
    var copy = new e.constructor(e.type, e);
    var allowed = locked.dispatchEvent(copy);
    if (!allowed || e.type === 'click' || e.type === 'dblclick' || e.type === 'auxclick' ||
        e.type === 'mousedown') {
      e.preventDefault();
    }
  }
  function listen(on) {
    RETARGET.forEach(function (type) {
      if (on) window.addEventListener(type, retarget, { capture: true, passive: false });
      else window.removeEventListener(type, retarget, { capture: true });
    });
  }

  // A sandboxed frame without `allow-pointer-lock` gets no lock, as in a
  // browser: the shell's thumbnail frames (frame-focus.ts, THUMB_SEAL) count
  // on it. A cross-origin parent cannot be read, and the walk stops there.
  function sandboxed() {
    try {
      for (var w = window; w !== w.parent; w = w.parent) {
        var frame = w.frameElement;
        if (!frame) return false;
        if (frame.hasAttribute('sandbox') && !frame.sandbox.contains('allow-pointer-lock')) return true;
      }
    } catch (e) { /* cross-origin */ }
    return false;
  }

  Element.prototype.requestPointerLock = function () {
    var el = this;
    return new Promise(function (resolve, reject) {
      var waiter = { resolve: resolve, reject: reject };
      if (el.ownerDocument !== document || !el.isConnected) {
        return fail([waiter], 'WrongDocumentError', 'The element is not in this document.');
      }
      if (sandboxed()) {
        return fail([waiter], 'SecurityError', 'Blocked pointer lock on an element because the element\'s frame is sandboxed and the \'allow-pointer-lock\' permission is not set.');
      }
      if (locked) {
        if (locked !== el) { locked = el; fire('pointerlockchange'); }
        return resolve();
      }
      if (pending) { pending.el = el; pending.waiters.push(waiter); return; }
      var activation = navigator.userActivation;
      if (!byTarget && activation && !activation.isActive) {
        return fail([waiter], 'NotAllowedError', 'A user gesture is required to request Pointer Lock.');
      }
      pending = { el: el, waiters: [waiter] };
      send(true);
    });
  };
  Document.prototype.exitPointerLock = function () {
    if (this !== document || (!locked && !pending)) return;
    exiting = !!locked;
    send(false);
  };
  Object.defineProperty(Document.prototype, 'pointerLockElement', {
    configurable: true, enumerable: true,
    get: function () { return this === document ? locked : null; },
  });

  return function deliver(kind, a, b) {
    if (kind === 'state') {
      var p = pending; pending = null;
      if (a) {
        if (!p || !p.el.isConnected) {  // nobody is waiting any more: give it back
          send(false);
          if (p) fail(p.waiters, 'WrongDocumentError', 'The element left the document.');
          return;
        }
        byTarget = false; exiting = false;
        locked = p.el; buttons = 0; listen(true);
        fire('pointerlockchange');
        p.waiters.forEach(function (w) { w.resolve(); });
      } else {
        byTarget = exiting; exiting = false;
        if (p) fail(p.waiters, 'NotAllowedError', 'The pointer lock request was refused.');
        if (locked) { locked = null; listen(false); fire('pointerlockchange'); }
      }
      return;
    }
    if (!locked) return;
    if (!locked.isConnected) { send(false); return; }
    var init = { bubbles: true, cancelable: true, composed: true, view: window,
                 clientX: x, clientY: y, screenX: sx, screenY: sy,
                 movementX: a, movementY: b, button: -1, buttons: buttons };
    var pointer = { pointerId: 1, pointerType: 'mouse', isPrimary: true };
    for (var k in init) pointer[k] = init[k];
    locked.dispatchEvent(new PointerEvent('pointermove', pointer));
    init.button = 0;
    if (locked) locked.dispatchEvent(new MouseEvent('mousemove', init));
  };
}))JS";

// `send(want)` of the shim: asks the view for the lock, or lets it go.
class PointerLockHandler : public CefV8Handler {
 public:
  PointerLockHandler() = default;

  bool Execute(const CefString& function,
               CefRefPtr<CefV8Value> object,
               const CefV8ValueList& arguments,
               CefRefPtr<CefV8Value>& retval,
               CefString& exception) override {
    CefRefPtr<CefV8Context> context = CefV8Context::GetCurrentContext();
    CefRefPtr<CefFrame> frame = context ? context->GetFrame() : nullptr;
    if (!frame) return false;
    CefRefPtr<CefProcessMessage> msg = CefProcessMessage::Create(kPointerLockRequest);
    msg->GetArgumentList()->SetBool(0, !arguments.empty() && arguments[0]->GetBoolValue());
    frame->SendProcessMessage(PID_BROWSER, msg);
    retval = CefV8Value::CreateUndefined();
    return true;
  }

 private:
  IMPLEMENT_REFCOUNTING(PointerLockHandler);
};

// ---- resize acknowledgement ---------------------------------------------------
//
// During a live resize the view holds the window's frame until the page has
// drawn at the new size (FRChromiumView.mm). Nothing in CEF reports that for
// a windowed browser, so the main frame does: two animation frames after each
// `resize` — the first runs before the new-size frame is drawn, the second
// once it has gone to the compositor — it sends its size in device pixels.
// Once at start too, so the view knows this document answers. Only the
// latest resize's report is sent: an older one still in flight would read
// the NEWER size before that size has drawn and end the view's wait early.
const char kResizeAckShim[] = R"JS((function (send) {
  'use strict';
  var generation = 0;
  function report() {
    var current = ++generation;
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        if (current !== generation) return;
        send(window.innerWidth, window.innerHeight, window.devicePixelRatio || 1);
      });
    });
  }
  window.addEventListener('resize', report, { passive: true });
  report();
}))JS";

// `send(w, h, dpr)` of the resize shim.
class ResizeAckHandler : public CefV8Handler {
 public:
  ResizeAckHandler() = default;

  bool Execute(const CefString& function,
               CefRefPtr<CefV8Value> object,
               const CefV8ValueList& arguments,
               CefRefPtr<CefV8Value>& retval,
               CefString& exception) override {
    CefRefPtr<CefV8Context> context = CefV8Context::GetCurrentContext();
    CefRefPtr<CefFrame> frame = context ? context->GetFrame() : nullptr;
    if (!frame || arguments.size() < 3) return false;
    CefRefPtr<CefProcessMessage> msg = CefProcessMessage::Create(kResizeAck);
    CefRefPtr<CefListValue> list = msg->GetArgumentList();
    for (size_t i = 0; i < 3; ++i) {
      list->SetDouble(i, arguments[i]->IsDouble() || arguments[i]->IsInt()
                             ? arguments[i]->GetDoubleValue()
                             : 0);
    }
    frame->SendProcessMessage(PID_BROWSER, msg);
    retval = CefV8Value::CreateUndefined();
    return true;
  }

 private:
  IMPLEMENT_REFCOUNTING(ResizeAckHandler);
};

// ---- screen sharing (D1785 / SPEC BT-30) ----------------------------------------
//
// An Alloy-style browser has no source picker: CEF answers a getDisplayMedia
// it is allowed with the whole first display, always (libcef's
// media_access_query.cc: no requested id → `screen:-1:0`), and the macOS
// system picker is wired only into Chrome's own UI layer. What CEF does honour
// is a requested id: the desktop source a page names in the legacy
// `getUserMedia({video: {mandatory: {chromeMediaSource: 'desktop',
// chromeMediaSourceId}}})` form is the one captured. So this shim, in every
// frame, makes getDisplayMedia ask the view (`send('pick', seq)`); the app
// asks the person and lets them choose a screen or a window
// (browser_screen_share.py); the answer comes back as `deliver('picked', seq,
// source, error)`, and the shim opens exactly that source with the ORIGINAL
// getUserMedia it keeps to itself. The view grants that one request
// (FRChromiumView.mm); a page naming a desktop source itself is refused here
// and there. Video only (no tab or system audio). While a share it opened is
// live the shim says so (`send('state', on)`): the tab wears the sharing mark.
//
// Evaluates to `install(send)`, which returns `deliver`. MediaDevices is a
// secure-context interface Blink adds to a new context only AFTER the
// engine's context-created hook has run, so the patch is retried at once
// (a microtask, then a task): before any click can ask. One that ran first
// and kept the original still gets nowhere: the view refuses any desktop
// request no pick opened. An insecure context never has it (nothing to do).
const char kScreenShareShim[] = R"JS((function (send) {
  'use strict';
  var gum = null, patched = false;
  var seq = 0, waiting = {}, tracks = [], timer = 0, shown = false;
  // The page's camera tracks (D1788): while a share is live the engine's
  // video access cannot tell the camera from the share; this can.
  var cams = [], camTimer = 0, camShown = false;

  function desktop(c) {
    function one(v) {
      if (!v || typeof v !== 'object') return false;
      var s = (v.mandatory && v.mandatory.chromeMediaSource) || v.chromeMediaSource;
      return s === 'desktop' || s === 'screen' || s === 'system' || s === 'tab';
    }
    return !!c && typeof c === 'object' && (one(c.video) || one(c.audio));
  }
  function refused(message) {
    return new DOMException(message || 'Permission denied', 'NotAllowedError');
  }
  function num(v, dflt) {
    if (typeof v === 'number' && v > 0) return v;
    if (v && typeof v === 'object') {
      var n = v.max || v.exact || v.ideal;
      if (typeof n === 'number' && n > 0) return n;
    }
    return dflt;
  }
  // Is a share this frame opened still live? Checked on every change, and
  // every 2 s while one is (a track stopped through the prototype, or the
  // shared window closing, is seen there).
  function check() {
    tracks = tracks.filter(function (t) { return t.readyState === 'live'; });
    var on = tracks.length > 0;
    if (on !== shown) { shown = on; send('state', on); }
    if (on && !timer) timer = setInterval(check, 2000);
    if (!on && timer) { clearInterval(timer); timer = 0; }
  }
  function watch(track) {
    tracks.push(track);
    var stop = track.stop, clone = track.clone;
    track.stop = function () { var r = stop.apply(this, arguments); check(); return r; };
    track.clone = function () { var t = clone.apply(this, arguments); watch(t); return t; };
    track.addEventListener('ended', check);
    check();
  }
  function checkCam() {
    cams = cams.filter(function (t) { return t.readyState === 'live'; });
    var on = cams.length > 0;
    if (on !== camShown) { camShown = on; send('cam', on); }
    if (on && !camTimer) camTimer = setInterval(checkCam, 1000);
    if (!on && camTimer) { clearInterval(camTimer); camTimer = 0; }
  }
  function watchCam(track) {
    cams.push(track);
    var stop = track.stop, clone = track.clone;
    track.stop = function () { var r = stop.apply(this, arguments); checkCam(); return r; };
    track.clone = function () { var t = clone.apply(this, arguments); watchCam(t); return t; };
    track.addEventListener('ended', checkCam);
    checkCam();
  }
  function allowedHere() {
    try {
      var p = document.permissionsPolicy || document.featurePolicy;
      return !p || typeof p.allowsFeature !== 'function' || p.allowsFeature('display-capture');
    } catch (e) { return true; }
  }

  function getDisplayMedia(options) {
    var self = this;
    options = options === undefined ? {} : options;
    if (!options || typeof options !== 'object' || options.video === false) {
      return Promise.reject(new TypeError("Failed to execute 'getDisplayMedia' on 'MediaDevices': video must be requested"));
    }
    if (!allowedHere()) return Promise.reject(refused('Access to the feature "display-capture" is disallowed by permissions policy.'));
    var v = options.video && typeof options.video === 'object' ? options.video : {};
    return new Promise(function (resolve, reject) {
      var id = ++seq;
      waiting[id] = function (source, error) {
        if (!source) { reject(refused(error)); return; }
        var mandatory = {
          chromeMediaSource: 'desktop', chromeMediaSourceId: source,
          maxWidth: num(v.width, 3840), maxHeight: num(v.height, 2160), maxFrameRate: num(v.frameRate, 30)
        };
        gum.call(self, { audio: false, video: { mandatory: mandatory } }).then(function (stream) {
          stream.getVideoTracks().forEach(watch);
          resolve(stream);
        }, reject);
      };
      send('pick', id);
    });
  }
  function getUserMedia(constraints) {
    if (desktop(constraints)) return Promise.reject(refused());
    // The page's constraints pass through untouched (D1789); only the
    // camera tracks it gets are watched.
    return gum.apply(this, arguments).then(function (stream) {
      try { stream.getVideoTracks().forEach(watchCam); } catch (e) {}
      return stream;
    });
  }
  function define(proto, name, fn) {
    Object.defineProperty(proto, name, { value: fn, writable: true, configurable: true, enumerable: true });
  }
  function patch() {
    if (patched) return;
    var MD = typeof MediaDevices !== 'undefined' && MediaDevices.prototype;
    if (!MD || typeof MD.getDisplayMedia !== 'function' || typeof MD.getUserMedia !== 'function') return;
    patched = true;
    gum = MD.getUserMedia;
    define(MD, 'getDisplayMedia', getDisplayMedia);
    define(MD, 'getUserMedia', getUserMedia);
    // The callback forms reach the same capture: a desktop source there too.
    ['getUserMedia', 'webkitGetUserMedia'].forEach(function (name) {
      var old = typeof Navigator !== 'undefined' && Navigator.prototype[name];
      if (typeof old !== 'function') return;
      define(Navigator.prototype, name, function (constraints, ok, fail) {
        if (desktop(constraints)) {
          if (typeof fail === 'function') setTimeout(function () { fail(refused()); }, 0);
          return;
        }
        return old.apply(this, arguments);
      });
    });
  }
  patch();
  if (!patched) {
    Promise.resolve().then(patch);
    setTimeout(patch, 0);
  }

  return function deliver(kind, id, source, error) {
    if (kind !== 'picked') return;
    var w = waiting[id];
    delete waiting[id];
    if (w) w(source || '', error || '');
  };
}))JS";

// `send(kind, value)` of the screen-share shim: 'pick' (seq), 'state' (on), or
// 'cam' (on: a camera track of this context is live, D1788).
class ScreenShareHandler : public CefV8Handler {
 public:
  ScreenShareHandler(FRCefApp* app, int ctx) : app_(app), ctx_(ctx) {}

  bool Execute(const CefString& function,
               CefRefPtr<CefV8Value> object,
               const CefV8ValueList& arguments,
               CefRefPtr<CefV8Value>& retval,
               CefString& exception) override {
    CefRefPtr<CefV8Context> context = CefV8Context::GetCurrentContext();
    CefRefPtr<CefFrame> frame = context ? context->GetFrame() : nullptr;
    if (!frame || arguments.size() < 2 || !arguments[0]->IsString()) return false;
    const std::string kind = arguments[0]->GetStringValue().ToString();
    CefRefPtr<CefProcessMessage> msg;
    if (kind == "pick") {
      msg = CefProcessMessage::Create(kScreenPick);
      msg->GetArgumentList()->SetInt(0, arguments[1]->GetIntValue());
      msg->GetArgumentList()->SetInt(1, ctx_);
    } else if (kind == "state") {
      const bool on = arguments[1]->GetBoolValue();
      app_->NoteScreenLive(ctx_, on);
      msg = CefProcessMessage::Create(kScreenState);
      msg->GetArgumentList()->SetBool(0, on);
      msg->GetArgumentList()->SetInt(1, ctx_);
    } else if (kind == "cam") {
      app_->NoteCameraLive(ctx_, arguments[1]->GetBoolValue());
      msg = CefProcessMessage::Create(kCameraState);
      msg->GetArgumentList()->SetBool(0, arguments[1]->GetBoolValue());
      msg->GetArgumentList()->SetInt(1, ctx_);
    } else {
      return false;
    }
    frame->SendProcessMessage(PID_BROWSER, msg);
    retval = CefV8Value::CreateUndefined();
    return true;
  }

 private:
  FRCefApp* app_;  // the process's app, alive as long as the process
  int ctx_;
  IMPLEMENT_REFCOUNTING(ScreenShareHandler);
};

}  // namespace

void FRCefApp::NoteCameraLive(int ctx, bool on) {
  auto it = screen_share_.find(ctx);
  if (it != screen_share_.end()) it->second.cam = on;
}

void FRCefApp::NoteScreenLive(int ctx, bool on) {
  auto it = screen_share_.find(ctx);
  if (it != screen_share_.end()) it->second.live = on;
}

void FRCefApp::OnBeforeCommandLineProcessing(const CefString& process_type,
                                             CefRefPtr<CefCommandLine> command_line) {
  if (!process_type.empty()) return;  // browser process only
  // A desktop app, not a kiosk: no first-run / default-browser noise, and
  // media autoplay without a gesture, as the WKWebView configuration allows
  // (setMediaTypesRequiringUserActionForPlayback_(0)).
  command_line->AppendSwitchWithValue("autoplay-policy", "no-user-gesture-required");
  // Chromium's own crash handling would need a reporter; keep it quiet.
  command_line->AppendSwitch("disable-breakpad");
  // An NSWindow another window fully covers is marked occluded, and
  // Chromium then treats its page as hidden: the renderer stops producing
  // frames and the compositor drops the last one (oldest hidden widgets
  // first). The CEF child layer is empty from then on, so Mission Control
  // and the Dock's window previews showed the host view's grey background
  // for the windows covered longest. WKWebView kept its last frame; keep
  // rendering occluded windows so the engine does too.
  command_line->AppendSwitch("disable-backgrounding-occluded-windows");
  // No keychain: the cookie-encryption key is Chromium's fixed mock one,
  // not a login-keychain item. The shared item ("Chromium Safe Storage",
  // every CEF app on the Mac) threw a keychain ACL prompt on first start;
  // the name is compile-time in Chromium, so renaming is not an option.
  // The windows only ever show the local server (window_policy), whose
  // one cookie is the LAN pairing secret for remote clients; the profile
  // holds UI state, and file permissions guard it the way they guard the
  // WKWebView store today.
  command_line->AppendSwitch("use-mock-keychain");
  // Test runs only (FR_FAKE_MEDIA=1, never set by the app): Chromium's fake
  // camera and microphone, so an off-screen check of getUserMedia, the
  // permission sheet and the in-use marks touches no real device and raises
  // no macOS prompt (D1788).
  // Never inside an app bundle: the shipped app ignores it whatever its
  // environment says, and a dev run that honours it says so once.
  const char* fake = getenv("FR_FAKE_MEDIA");
  if (fake && fake[0] == '1' && !fake[1]) {
    char exe[4096];
    uint32_t size = sizeof(exe);
    const bool bundled = _NSGetExecutablePath(exe, &size) != 0 ||
                         strstr(exe, ".app/Contents/") != nullptr;
    if (bundled) {
      LOG(WARNING) << "FusedChromium: FR_FAKE_MEDIA ignored inside an app bundle";
    } else {
      LOG(WARNING) << "FusedChromium: FR_FAKE_MEDIA=1: fake camera and microphone, audio muted (test run)";
      command_line->AppendSwitch("use-fake-device-for-media-stream");
      // A test run never makes a sound: no output device opens at all.
      command_line->AppendSwitch("mute-audio");
    }
  }
}

void FRCefApp::OnScheduleMessagePumpWork(int64_t delay_ms) {
  if (schedule_) schedule_(delay_ms);
}

void AllowAutomaticDownloads(CefRefPtr<CefRequestContext> context) {
  // Chromium's automatic-downloads limiter (DownloadRequestLimiter), which
  // WebKit never had. After a page's first download it asks before the next
  // one, and the answer is saved in the profile (root_cache_path persists it
  // across launches) as a content setting for the frame's origin. Before the
  // permission handler granted that prompt it denied it for any origin but
  // the local server, so every profile that ever downloaded twice from a
  // framed workbench canvas holds BLOCK for https://www.fused.io: the limiter
  // reads BLOCK and refuses the second download without asking, so granting
  // the prompt never got the chance to help. Clear those saved answers and
  // make "allow" the default, so a page downloads as often as it asks and
  // the prompt is never raised. A browser profile's context is a profile of
  // its own, so it gets the same (browser_views' press rule is what limits a
  // web page's downloads).
  if (!context) return;
  CefString error;
  if (!context->SetPreference("profile.content_settings.exceptions.automatic_downloads",
                              nullptr, error)) {
    LOG(WARNING) << "could not clear saved automatic-downloads settings: "
                 << error.ToString();
  }
  context->SetContentSetting(CefString(), CefString(),
                             CEF_CONTENT_SETTING_TYPE_AUTOMATIC_DOWNLOADS,
                             CEF_CONTENT_SETTING_VALUE_ALLOW);
}

namespace {

class ProfileContextHandler : public CefRequestContextHandler {
 public:
  ProfileContextHandler() = default;
  void OnRequestContextInitialized(CefRefPtr<CefRequestContext> request_context) override {
    AllowAutomaticDownloads(request_context);
  }

 private:
  IMPLEMENT_REFCOUNTING(ProfileContextHandler);
  DISALLOW_COPY_AND_ASSIGN(ProfileContextHandler);
};

}  // namespace

CefRefPtr<CefRequestContextHandler> CreateProfileContextHandler() {
  return new ProfileContextHandler();
}

void FRCefApp::OnContextInitialized() {
  AllowAutomaticDownloads(CefRequestContext::GetGlobalContext());
}

void FRCefApp::OnBrowserCreated(CefRefPtr<CefBrowser> browser,
                                CefRefPtr<CefDictionaryValue> extra_info) {
  std::vector<std::string> names;
  if (extra_info && extra_info->HasKey(kHandlerNamesKey)) {
    CefRefPtr<CefListValue> list = extra_info->GetList(kHandlerNamesKey);
    if (list) {
      for (size_t i = 0; i < list->GetSize(); ++i) names.push_back(list->GetString(i));
    }
  }
  handler_names_[browser->GetIdentifier()] = std::move(names);
}

void FRCefApp::OnContextCreated(CefRefPtr<CefBrowser> browser,
                                CefRefPtr<CefFrame> frame,
                                CefRefPtr<CefV8Context> context) {
  // Pointer lock, in every frame of every browser (see kPointerLockShim).
  CefRefPtr<CefV8Value> install;
  CefRefPtr<CefV8Exception> error;
  if (context->Eval(kPointerLockShim, CefString(), 0, install, error) && install &&
      install->IsFunction()) {
    CefV8ValueList args;
    args.push_back(CefV8Value::CreateFunction("send", new PointerLockHandler()));
    CefRefPtr<CefV8Value> deliver = install->ExecuteFunction(nullptr, args);
    if (deliver && deliver->IsFunction()) {
      pointer_lock_[frame->GetIdentifier().ToString()] = {context, deliver};
    }
  }

  // Screen sharing, in every context (see kScreenShareShim).
  const int shareCtx = ++next_share_ctx_;
  CefRefPtr<CefV8Value> installShare;
  CefRefPtr<CefV8Exception> shareError;
  if (context->Eval(kScreenShareShim, CefString(), 0, installShare, shareError) && installShare &&
      installShare->IsFunction()) {
    CefV8ValueList args;
    args.push_back(CefV8Value::CreateFunction("send", new ScreenShareHandler(this, shareCtx)));
    CefRefPtr<CefV8Value> deliver = installShare->ExecuteFunction(nullptr, args);
    if (deliver && deliver->IsFunction()) {
      screen_share_[shareCtx] = {context, deliver, false};
    }
  }

  // The resize acknowledgement, main frame only (see kResizeAckShim).
  if (frame->IsMain()) {
    CefRefPtr<CefV8Value> installAck;
    CefRefPtr<CefV8Exception> ackError;
    if (context->Eval(kResizeAckShim, CefString(), 0, installAck, ackError) && installAck &&
        installAck->IsFunction()) {
      CefV8ValueList args;
      args.push_back(CefV8Value::CreateFunction("send", new ResizeAckHandler()));
      installAck->ExecuteFunction(nullptr, args);
    }
  }

  auto it = handler_names_.find(browser->GetIdentifier());
  if (it == handler_names_.end() || it->second.empty()) return;
  // window.webkit.messageHandlers.<name>.postMessage — the shape the shell's
  // theme.ts / dock.ts already feature-detect, so the page needs no change.
  CefRefPtr<CefV8Value> global = context->GetGlobal();
  CefRefPtr<CefV8Value> webkit = CefV8Value::CreateObject(nullptr, nullptr);
  CefRefPtr<CefV8Value> handlers = CefV8Value::CreateObject(nullptr, nullptr);
  for (const std::string& name : it->second) {
    CefRefPtr<CefV8Value> handler = CefV8Value::CreateObject(nullptr, nullptr);
    CefRefPtr<CefV8Value> fn =
        CefV8Value::CreateFunction("postMessage", new PostMessageHandler(name));
    handler->SetValue("postMessage", fn, V8_PROPERTY_ATTRIBUTE_READONLY);
    handlers->SetValue(name, handler, V8_PROPERTY_ATTRIBUTE_READONLY);
  }
  webkit->SetValue("messageHandlers", handlers, V8_PROPERTY_ATTRIBUTE_READONLY);
  global->SetValue("webkit", webkit, V8_PROPERTY_ATTRIBUTE_READONLY);
}

void FRCefApp::OnContextReleased(CefRefPtr<CefBrowser> browser,
                                 CefRefPtr<CefFrame> frame,
                                 CefRefPtr<CefV8Context> context) {
  // A document going away with a share on: the share is over (the capture
  // ends with the document; the tab's mark goes).
  for (auto share = screen_share_.begin(); share != screen_share_.end(); ++share) {
    if (!share->second.context->IsSame(context)) continue;
    const bool live = share->second.live;
    const bool cam = share->second.cam;
    const int ctx = share->first;
    screen_share_.erase(share);
    if (live) {
      CefRefPtr<CefProcessMessage> msg = CefProcessMessage::Create(kScreenState);
      msg->GetArgumentList()->SetBool(0, false);
      msg->GetArgumentList()->SetInt(1, ctx);
      frame->SendProcessMessage(PID_BROWSER, msg);
    }
    if (cam) {  // its camera tracks end with it too
      CefRefPtr<CefProcessMessage> msg = CefProcessMessage::Create(kCameraState);
      msg->GetArgumentList()->SetBool(0, false);
      msg->GetArgumentList()->SetInt(1, ctx);
      frame->SendProcessMessage(PID_BROWSER, msg);
    }
    break;
  }
  auto it = pointer_lock_.find(frame->GetIdentifier().ToString());
  // A frame's next document can get its context before the old one is
  // released: only the entry of the context going away is dropped.
  if (it == pointer_lock_.end() || !it->second.context->IsSame(context)) return;
  pointer_lock_.erase(it);
  // The document is going away: a lock it held goes with it (the view
  // ignores this from a frame that holds none).
  CefRefPtr<CefProcessMessage> msg = CefProcessMessage::Create(kPointerLockRequest);
  msg->GetArgumentList()->SetBool(0, false);
  frame->SendProcessMessage(PID_BROWSER, msg);
}

bool FRCefApp::OnProcessMessageReceived(CefRefPtr<CefBrowser> browser,
                                        CefRefPtr<CefFrame> frame,
                                        CefProcessId source_process,
                                        CefRefPtr<CefProcessMessage> message) {
  const std::string name = message->GetName().ToString();
  if (name == kScreenPicked) {
    CefRefPtr<CefListValue> list = message->GetArgumentList();
    auto share = screen_share_.find(list->GetInt(1));
    if (share == screen_share_.end()) return true;  // that context is gone
    CefRefPtr<CefV8Context> context = share->second.context;
    if (!context->Enter()) return true;
    CefV8ValueList args;
    args.push_back(CefV8Value::CreateString("picked"));
    args.push_back(CefV8Value::CreateInt(list->GetInt(0)));
    args.push_back(CefV8Value::CreateString(list->GetString(2)));
    args.push_back(CefV8Value::CreateString(list->GetString(3)));
    CefRefPtr<CefV8Value> deliver = share->second.deliver;
    deliver->ExecuteFunction(nullptr, args);
    context->Exit();
    return true;
  }
  const bool state = name == kPointerLockState;
  if (!state && name != kPointerLockMove) return false;
  auto it = pointer_lock_.find(frame->GetIdentifier().ToString());
  if (it == pointer_lock_.end()) return true;
  CefRefPtr<CefListValue> list = message->GetArgumentList();
  CefV8ValueList args;
  // Values are created inside the frame's context.
  CefRefPtr<CefV8Context> context = it->second.context;
  if (!context->Enter()) return true;
  if (state) {
    args.push_back(CefV8Value::CreateString("state"));
    args.push_back(CefV8Value::CreateBool(list->GetBool(0)));
  } else {
    args.push_back(CefV8Value::CreateString("move"));
    args.push_back(CefV8Value::CreateDouble(list->GetDouble(0)));
    args.push_back(CefV8Value::CreateDouble(list->GetDouble(1)));
  }
  CefRefPtr<CefV8Value> deliver = it->second.deliver;
  deliver->ExecuteFunction(nullptr, args);
  context->Exit();
  return true;
}

}  // namespace fused
