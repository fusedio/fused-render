"""Browser tabs (SPEC §58): the native web views of one window — macOS,
Chromium windows only.

`browser_policy.py` holds the protocol, the policy and the geometry; this
module enacts them with AppKit. One `BrowserViews` per window that ever
hosted a browser tab (`WindowManager.browser_message` builds it on the first
message), holding one `FRChromiumView` per browser tab the window's host
document asked for.

HOW A VIEW SITS IN THE WINDOW. The window's content view is the shell's own
web view. Each browser view is put in a plain box (`_BrowserClip`) that is a
SUBVIEW of that content view, framed exactly over the tab page's empty slot
(the host sends the rectangle in its own CSS pixels on every change). So the
web page is drawn over the shell — which is the problem too: everything the
shell paints over the tab area (a rail card, a menu, a tooltip, a modal)
would be underneath. The host therefore sends HOLES with the rectangle: the
box's layer is masked so the shell shows through each hole, and the box
gives the pointer up there (`hitTest_`), so a press in a hole lands on the
shell's own element exactly as if the web page were part of the document.
A modal's scrim is drawn as a `dim` layer over the page instead, with the
whole box out of the pointer's way (`block`).

WHO HAS THE KEYBOARD. AppKit gives it to the view that was clicked, so a
click in the page or in the shell just works. Everything else is asked for
by the host (`focus`): the first responder Chromium takes keys on is the
widget view deep inside an `FRChromiumView`, found by class name
(`_key_view`). A view that lands in the window must not take the keyboard by
itself (the framework makes itself first responder on arrival): the
responder from before is put back.

KEYS THE SHELL OWNS. While a web page has the keyboard, ⌘T / ⌘W / ⌘K / ⌘L
would go to that page and then to the menu (⌘W: Close Window). A local event
monitor takes the combos the host named in its `hello`, hands each to the
host as a `key` event and performs the menu's default only when the host
says it did not use it.

macOS only; imported lazily, never at module level by anything that runs
elsewhere. Every method runs on the main thread.
"""
from __future__ import annotations

import json
import logging
import threading
import time
import weakref

import objc
from AppKit import (
    NSAlert,
    NSAlertFirstButtonReturn,
    NSApp,
    NSEvent,
    NSMakeRect,
    NSObject,
    NSTextField,
    NSView,
)
from Foundation import NSKeyValueObservingOptionNew, NSURL, NSURLRequest

from fused_render import browser_caps as bc
from fused_render import browser_policy as bp
from fused_render import window_policy

logger = logging.getLogger(__name__)

_KVO_KEYS = ("title", "URL", "canGoBack", "canGoForward", "isLoading")
#: How long a view made for a web page's popup waits for the host to open
#: its tab before it is closed again.
ADOPT_TTL_S = 20.0
#: How long a forwarded key waits for the host's answer before it is let go.
KEY_ANSWER_S = 3.0
#: Popups waiting for their tab at one time, and the number of views past
#: which a page's popups are refused: a page opening tabs is a page opening
#: browsers.
MAX_WAITING_POPUPS = 4
MAX_VIEWS_FOR_POPUPS = 48
#: Icon reports taken from a page per address (the probe asks twice).
ICON_REPORTS = 4
#: `_create`'s "resolve the profile's store here" (a popup passes its
#: opener's store instead, None included).
_RESOLVE = object()

# FRNavigationPolicy (chromium/native/FRChromiumView.h)
_ALLOW, _CANCEL, _DOWNLOAD = 0, 1, 2
# NSEvent types and masks the monitor reads: a key press, and every mouse
# button going down.
_KEY_DOWN, _RIGHT_DOWN = 10, 3
_INPUT_MASK = (1 << 10) | (1 << 1) | (1 << 3) | (1 << 25)
_WIDTH_HEIGHT_SIZABLE = 2 | 16
_ABOVE = 1  # NSWindowAbove


def _sig(signature: bytes):
    """A delegate method with an explicit ObjC type signature (the framework
    declares integer and BOOL returns; PyObjC would infer `id`)."""
    def wrap(fn):
        return objc.selector(fn, signature=signature)
    return wrap


def _url_string(url) -> str | None:
    return str(url.absoluteString()) if url is not None else None


#: THE PERSON'S ACTIONS (D1745): what the reader's own press or key landed
#: on, described in the page at that moment — its role and its visible text
#: or label (at most PERSON_TEXT_MAX characters), never what is typed; a
#: password, card or one-time-code field is only "private".
PERSON_LOG_MAX = 10
PERSON_TEXT_MAX = 60
_DESCRIBE_FN = r"""function(el, how) {
  if (!el || el.nodeType !== 1) return null;
  const ACT = 'a,button,input,select,textarea,summary,label,[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],[role=radio],[role=switch],[role=textbox],[role=combobox],[contenteditable=true],[onclick]';
  let t = el.closest(ACT);
  if (!t) { for (let a = el, i = 0; a && a !== document.body && i < 6; a = a.parentElement, i++) if (getComputedStyle(a).cursor === 'pointer') { t = a; break; } }
  t = t || el;
  if (t.tagName === 'LABEL' && t.control) t = t.control;
  const tag = t.tagName.toLowerCase(), type = (t.type || '').toLowerCase(), r = (t.getAttribute('role') || '').toLowerCase();
  const field = tag === 'textarea' || t.isContentEditable || r === 'textbox' || r === 'combobox' ||
    (tag === 'input' && !['button', 'submit', 'reset', 'checkbox', 'radio', 'image', 'file', 'range', 'color'].includes(type));
  const ac = (t.autocomplete || '').toLowerCase();
  const hint = [ac, t.name, t.id, t.getAttribute('aria-label'), t.placeholder].filter(Boolean).join(' ').toLowerCase();
  const priv = field && (type === 'password' || /password|one-time-code|^cc-|cc-/.test(ac) ||
    /(card.?number|cardnum|cc.?num|credit.?card|cvc|cvv|csc|security.?code|otp|one.?time|passcode|pin|ssn)/.test(hint));
  const clean = s => String(s || '').trim().replace(/\s+/g, ' ').slice(0, """ + str(PERSON_TEXT_MAX) + r""");
  const label = () => clean((t.labels && t.labels[0] && t.labels[0].innerText) || t.getAttribute('aria-label') ||
    t.placeholder || t.title || t.name || '');
  const role = field ? 'field' : (r || ({a: 'link', button: 'button', select: 'dropdown', summary: 'button'}[tag]) ||
    (tag === 'input' ? (type === 'checkbox' || type === 'radio' ? type : 'button') : 'element'));
  const text = field ? label() : clean(t.getAttribute('aria-label') || t.innerText || (tag === 'input' ? t.value : '') || t.title || t.alt || label());
  return {how, role, text: priv ? '' : text, private: !!priv};
}"""


def _devtools_error(error) -> str:
    """The sentence in an engine DevTools failure (a JSON `{code, message}`
    or plain text)."""
    text = str(error)
    try:
        msg = json.loads(text).get("message")
    except (ValueError, AttributeError):
        msg = None
    return str(msg) if msg else text


def run_on_main(fn, timeout: float = 5.0):
    """``fn()`` on the AppKit main thread, its value; its exception is raised
    here, TimeoutError when the main thread does not get to it in time.
    Server thread only."""
    if threading.current_thread() is threading.main_thread():
        raise RuntimeError("run_on_main waits for the main thread: never call it there")
    from PyObjCTools import AppHelper

    box: dict = {}
    done = threading.Event()

    def call():
        try:
            box["value"] = fn()
        except Exception as exc:  # noqa: BLE001 — raised on the caller's thread
            box["error"] = exc
        finally:
            done.set()

    AppHelper.callAfter(call)
    if not done.wait(timeout):
        raise TimeoutError("the app did not answer in %.0f s" % timeout)
    if "error" in box:
        raise box["error"]
    return box.get("value")


#: `learning_on`'s answer and when it was read: the preference is a file
#: read, and a press asks it.
_LEARN = [0.0, False]


def learning_on(fresh: bool = False) -> bool:
    """Is "Learn from my browsing" in force (D1747): Browser tabs on and its
    switch on (default on). Read at most every few seconds; ``fresh`` reads
    the preference now (filing a visit asks so: a switch turned off a moment
    ago files nothing). Main thread."""
    now = time.monotonic()
    if fresh or now - _LEARN[0] > 3.0:
        try:
            from fused_render.shell import prefs

            _LEARN[1] = bool(prefs.browser_tabs_enabled() and prefs.browser_learn_enabled())
        except Exception:  # noqa: BLE001 — unknown is off
            _LEARN[1] = False
        _LEARN[0] = now
    return _LEARN[1]


def stop_learning() -> None:
    """Learning turned off: every tab drops what it was recording, unfiled.
    Main thread."""
    _LEARN[0] = 0.0
    for owner in list(_owners):
        for entry in owner._views.values():
            entry.visit = None


def _switch_on() -> bool:
    try:
        from fused_render.shell import prefs

        return prefs.browser_enabled()
    except Exception:  # noqa: BLE001 — unknown is off
        return False


def shut_down() -> None:
    """Browser went off (D1803): every window's tabs close, what they were
    recording is dropped, and no window has any until its page says hello
    with the switch on. Main thread."""
    stop_learning()
    for owner in list(_owners):
        try:
            owner.message('{"op": "bye"}')
        except Exception:  # noqa: BLE001 — the other windows still close
            logger.debug("browser: a window's tabs did not close", exc_info=True)


def front_window():
    """The `BrowserViews` of the window a new browser tab goes to: the key
    host window, else the main, else the frontmost visible one; None with no
    window that has browser tabs. Main thread."""
    shown = [o for o in list(_owners)
             if o.enabled and o.window is not None and o.window.ns is not None
             and o.window.ns.isVisible() and not o.window.ns.isMiniaturized()]
    if not shown:
        return None
    for test in (lambda ns: ns.isKeyWindow(), lambda ns: ns.isMainWindow()):
        hit = next((o for o in shown if test(o.window.ns)), None)
        if hit is not None:
            return hit
    return min(shown, key=lambda o: o.window.ns.orderedIndex())


def chat_tab(chat: str):
    """``(owner, view id)`` of the tab that carries ``chat`` (`chat=` in its
    address), or None. Main thread."""
    if not chat:
        return None
    for owner in list(_owners):
        if not owner.enabled:
            continue
        for entry in owner._views.values():
            if entry.chat == chat and entry.deadline is None:
                return owner, entry.id
    return None


def on_screen_tab():
    """``(owner, view id)`` of the browser tab on screen, or None. With
    several windows showing one: the key window's, else the main window's,
    else the frontmost. A minimized or hidden window shows nothing. Main
    thread."""
    shown = []
    for owner in list(_owners):
        window = owner.window
        ns = window.ns if window is not None else None
        if not owner.enabled or ns is None or not ns.isVisible() or ns.isMiniaturized():
            continue
        vid = owner.shown_id()
        if vid is not None:
            shown.append((owner, vid, ns))
    if not shown:
        return None
    for test in (lambda ns: ns.isKeyWindow(), lambda ns: ns.isMainWindow()):
        hit = next((s for s in shown if test(s[2])), None)
        if hit is not None:
            return hit[0], hit[1]
    owner, vid, _ns = min(shown, key=lambda s: s[2].orderedIndex())
    return owner, vid


class _BrowserClip(NSView):
    """The box one web view sits in: framed over the tab page's slot, masked
    where the shell paints over it, and out of the pointer's way there."""

    def isFlipped(self):
        return True

    def hitTest_(self, point):
        if getattr(self, "fr_block", False):
            return None
        holes = getattr(self, "fr_holes", None)
        if holes:
            local = self.convertPoint_fromView_(point, self.superview())
            if bp.in_hole(holes, local.x, local.y):
                return None
        return objc.super(_BrowserClip, self).hitTest_(point)


class _BrowserDim(NSView):
    """A modal scrim's colour over the web page. Never takes the pointer."""

    def hitTest_(self, point):
        return None


def _key_view(root, skip_boxes: bool = False):
    """The view Chromium takes key events on inside ``root`` (an
    `FRChromiumView`): its widget view, by class name — the framework's own
    `focusBrowserView` stops one level short of it, where typed keys go
    nowhere. ``skip_boxes``: do not look inside browser boxes (``root`` is
    the window's own view, whose subviews they are)."""
    stack = [root]
    while stack:
        view = stack.pop()
        if skip_boxes and isinstance(view, _BrowserClip):
            continue
        try:
            if str(view.className()) == "RenderWidgetHostViewCocoa":
                return view
            stack.extend(list(view.subviews() or ()))
        except Exception:  # noqa: BLE001 — a view going away mid-walk
            continue
    return None


class _Entry:
    """One web view of a window."""

    __slots__ = ("id", "clip", "view", "delegate", "dim", "mask", "frame", "holes",
                 "deadline", "last_state", "was_loading", "queued", "keeper",
                 "probed", "icon", "held", "touched", "menu_until", "free_download",
                 "dialogs", "muted", "icon_budget", "download_press", "asked",
                 "profile", "store", "chat", "tool_press", "drive_dialogs", "failed",
                 "watched", "person_log", "logged_url", "visit", "recent", "recent_url",
                 "awake", "backstage", "last_frame", "media_told")

    def __init__(self, vid, clip, view, delegate, profile=None, store=None):
        self.id = vid
        # The browser profile the view was made for (D1741 / SPEC BT-15): its
        # id as the tab named it (None: the default one), and the engine
        # store its cookies live in (None: the global store). Fixed for the
        # view's life; its popups and the tabs it opens get the same.
        self.profile: str | None = profile
        self.store: str | None = store
        self.clip = clip
        self.view = view
        self.delegate = delegate
        # The address last asked of the view (its creation, a typed load):
        # what the window's Copy URL means until the view says where it is.
        self.asked: str | None = None
        self.dim = None
        self.mask = None
        self.frame = None
        self.holes: list = []
        # Set while the view waits for the host to adopt it (a popup).
        self.deadline: float | None = None
        self.last_state: dict | None = None
        self.was_loading = False
        self.queued = False
        # Who had the keyboard when this view was made, until the host asks
        # for it or its first page has loaded (`_settle`).
        self.keeper = None
        # The address whose document was last asked for its icon, and the
        # icon last told to the host.
        self.probed: str | None = None
        self.icon: str | None = None
        # A failure or crash reported while no tab had adopted the view yet.
        self.held: dict | None = None
        # When the reader last pressed a key or a button in this page, and
        # until when a right-click's menu may still open a tab
        # (`browser_policy.activated`).
        self.touched = 0.0
        self.menu_until = 0.0
        # Per address: one download nobody pressed for, the dialogs shown,
        # "no more dialogs from this page", the icon reports still taken.
        self.free_download = True
        self.download_press = 0.0
        self.dialogs = 0
        self.muted = False
        self.icon_budget = ICON_REPORTS
        # The chat the tab carries (`chat=`, the host's sync): its browser
        # tools act on this view (D1745).
        self.chat: str | None = None
        # The chat's browser tools (D1745): when one of their clicks or keys
        # last pressed in this page (a press for the page's new tab, as the
        # reader's is), the page dialogs they answer meanwhile, and the last
        # load that failed.
        self.tool_press = 0.0
        self.drive_dialogs: dict | None = None
        self.failed: dict | None = None
        # The person's own actions in this page since the chat's last call
        # (`take_person_log`): kept only once a chat has driven the view.
        self.watched = False
        self.person_log: list = []
        self.logged_url: str | None = None
        # "Learn from my browsing" (D1747): the site visit this tab is in, its
        # steps kept in memory until it ends and is filed — else None.
        self.visit: dict | None = None
        # The person's last few actions on this page's tab, for its quick
        # actions (`browser_actions`, D1748): clicks, an Enter in a field and
        # the moves they made, described as the chat's log is; in memory only.
        self.recent: list = []
        self.recent_url: str | None = None
        # KEPT AWAKE (D1745): a chat's browser tools are using this view
        # (`keep_awake`). Off screen it then stays in the window, unhidden but
        # transparent and out of the pointer's way (`backstage`), so the
        # engine keeps its page visible: frames, timers and the renderer's
        # priority as a shown tab's. A hidden view's renderer is backgrounded
        # by the system and starves on a busy Mac (measured).
        self.awake = False
        self.backstage = False
        # The frame it was last placed at (`frame` is None while off screen).
        self.last_frame = None
        # The host was told this address has a video it cannot play.
        self.media_told = False

    def on_screen(self) -> bool:
        """Is this view's box shown to the reader (not hidden, not backstage)?"""
        return not self.clip.isHidden() and not self.backstage


# ---- the delegate of one web view ----------------------------------------------------

def _guarded(default):
    """A delegate callback that never raises into Chromium: a Python
    exception there becomes an Objective-C one unwinding through the
    engine's C++. It logs and answers ``default`` (refuse, nothing, no)."""
    def wrap(fn):
        def call(self, *args):
            try:
                return fn(self, *args)
            except Exception:  # noqa: BLE001
                logger.exception("browser view callback %s failed", fn.__name__)
                return default
        call.__name__ = fn.__name__
        return call
    return wrap


class _BrowserDelegate(NSObject):
    """`FRChromiumViewDelegate` + the KVO observer of one web view. A web
    page is not the app: nothing here consults the window's own policy
    (`window_policy`) except for what a download or an un-showable response
    means, which is the same everywhere."""

    def initWithOwner_viewId_(self, owner, vid):
        self = objc.super(_BrowserDelegate, self).init()
        if self is None:
            return None
        self._owner = owner
        self._id = vid
        return self

    # Plain Python helpers: without the decorator PyObjC reads a method name
    # as a selector and counts its underscores as arguments.
    @objc.python_method
    def _window_delegate(self):
        owner = self._owner
        window = owner.window if owner is not None else None
        return window.delegate if window is not None else None

    # ---- navigation -------------------------------------------------------------

    @_sig(b"q@:@@")
    @_guarded(_CANCEL)
    def chromiumView_decidePolicyForNavigationAction_(self, view, action):
        from AppKit import NSEventModifierFlagCommand

        owner = self._owner
        if owner is None:
            return _CANCEL
        url = _url_string(action.URL())
        verdict = bp.nav_action(
            url,
            is_main_frame=bool(action.isMainFrame()),
            has_target_frame=bool(action.hasTargetFrame()),
            wants_download=bool(action.isDownload()),
            new_tab_modifier=bool(int(action.modifierFlags()) & NSEventModifierFlagCommand)
            or int(action.buttonNumber()) == 2,
            user_gesture=bool(action.isUserGesture()),
        )
        if verdict == "allow":
            return _ALLOW
        if verdict == "download":
            return _DOWNLOAD
        if verdict == "new_tab":
            owner.open_tab(url, self._id)
        elif verdict == "ask_external":
            # The question is a modal panel: asked on the next turn of the
            # run loop, never inside this callback (a modal loop under the
            # engine's message pump freezes every window). The navigation is
            # cancelled either way.
            from PyObjCTools import AppHelper

            AppHelper.callAfter(owner.ask_external, url)
        else:
            logger.info("browser view %s: navigation to %s refused", self._id,
                        bp.scheme_of(url) or "?")
        return _CANCEL

    @_sig(b"q@:@@ZZ@")
    @_guarded(_ALLOW)
    def chromiumView_decidePolicyForResponseWithMIMEType_isMainFrame_canShow_contentDisposition_(
            self, view, mime, is_main, can_show, disposition):
        verdict = window_policy.response_action(
            is_main_frame=bool(is_main), can_show_mime=bool(can_show),
            content_disposition=str(disposition) if disposition else None)
        return _DOWNLOAD if verdict == "download" else _ALLOW

    @_sig(b"v@:@q@@")
    @_guarded(None)
    def chromiumView_didFailNavigationWithCode_URL_description_(self, view, code, url, desc):
        owner = self._owner
        if owner is not None:
            owner.view_failed(self._id, int(code), _url_string(url), str(desc or ""))

    @_sig(b"v@:@")
    @_guarded(None)
    def chromiumViewRenderProcessDidTerminate_(self, view):
        owner = self._owner
        if owner is not None:
            owner.view_crashed(self._id)

    @_sig(b"v@:@Z")
    @_guarded(None)
    def chromiumView_fullscreenDidChange_(self, view, on):
        # The page's own full screen (a video's) fills its view: the host is
        # told, so the suggestion pills on the page step aside (D1784). The
        # window itself is left as it is.
        owner = self._owner
        if owner is not None and owner.enabled and owner.has_view(self._id):
            owner._emit(bp.fullscreen_event(self._id, bool(on)))

    # ---- popups ------------------------------------------------------------------

    @_sig(b"@@:@@")
    @_guarded(None)
    def chromiumView_createViewForPopupWithURL_(self, view, url):
        owner = self._owner
        if owner is None:
            return None
        return owner.popup(self._id, _url_string(url))

    @_sig(b"v@:@")
    @_guarded(None)
    def chromiumViewDidRequestClose_(self, view):
        owner = self._owner
        if owner is not None:
            from PyObjCTools import AppHelper

            AppHelper.callAfter(owner.view_wants_close, self._id)

    # ---- downloads: the window's own, they land in ~/Downloads -------------------

    @_sig(b"@@:@@@")
    @_guarded(None)
    def chromiumView_destinationForDownloadWithSuggestedFilename_URL_(self, view, suggested, url):
        owner, d = self._owner, self._window_delegate()
        if owner is None or d is None or not owner.download_allowed(self._id):
            return None  # cancelled
        return d.chromiumView_destinationForDownloadWithSuggestedFilename_URL_(view, suggested, url)

    @_sig(b"v@:@@")
    @_guarded(None)
    def chromiumView_downloadDidFinish_(self, view, path):
        d = self._window_delegate()
        if d is not None:
            d.chromiumView_downloadDidFinish_(view, path)

    @_sig(b"v@:@@@")
    @_guarded(None)
    def chromiumView_downloadDidFail_error_(self, view, path, message):
        d = self._window_delegate()
        if d is not None:
            d.chromiumView_downloadDidFail_error_(view, path, message)

    # ---- dialogs: they say whose page is asking, and can be told to stop ----------
    # (The framework calls these on a turn of their own, outside the engine's
    # message pump, so a modal panel here is safe.)

    @objc.python_method
    def _dialog(self, view, text, cancel: bool = False, field=None):
        """One page dialog as an NSAlert, or None when the page was told to
        stop showing them. From a page's second dialog on, the panel offers
        "Don't let this page show more dialogs": a page looping `alert()`
        would otherwise hold every window of the app."""
        owner = self._owner
        if owner is None:
            return None
        # A dialog the chat's browser tools opened (D1745): answered for them,
        # never shown: an alert is OK, a confirm / prompt as the call asked
        # (cancel unless it said accept); its text goes back in the answer.
        caught = owner.dialog_caught(self._id, "prompt" if field is not None else "confirm" if cancel else "alert", text)
        if caught is not None:
            return NSAlertFirstButtonReturn if caught else NSAlertFirstButtonReturn + 1
        if not owner.dialog_allowed(self._id):
            return None
        host = bp.host_of(_url_string(view.URL()))
        alert = NSAlert.alloc().init()
        alert.setMessageText_(f"{host} says" if host else "This page says")
        alert.setInformativeText_(str(text))
        alert.addButtonWithTitle_("OK")
        if cancel:
            alert.addButtonWithTitle_("Cancel")
        if field is not None:
            alert.setAccessoryView_(field)
            alert.window().setInitialFirstResponder_(field)
        offer = owner.dialog_shown(self._id)
        if offer:
            alert.setShowsSuppressionButton_(True)
            alert.suppressionButton().setTitle_("Don’t let this page show more dialogs")
        answer = alert.runModal()
        if offer and int(alert.suppressionButton().state()) == 1:
            owner.mute_dialogs(self._id)
        return answer

    @_sig(b"v@:@@")
    @_guarded(None)
    def chromiumView_runJavaScriptAlert_(self, view, message):
        self._dialog(view, message)

    @_sig(b"Z@:@@")
    @_guarded(False)
    def chromiumView_runJavaScriptConfirm_(self, view, message):
        return self._dialog(view, message, cancel=True) == NSAlertFirstButtonReturn

    @_sig(b"@@:@@@")
    @_guarded(None)
    def chromiumView_runJavaScriptPrompt_defaultText_(self, view, prompt, default_text):
        field = NSTextField.alloc().initWithFrame_(NSMakeRect(0, 0, 300, 24))
        field.setStringValue_(str(default_text or ""))
        if self._dialog(view, prompt, cancel=True, field=field) == NSAlertFirstButtonReturn:
            return str(field.stringValue())
        return None

    @_sig(b"@@:@ZZ")
    @_guarded(None)
    def chromiumView_runOpenPanelAllowingMultiple_directories_(self, view, multiple, directories):
        d = self._window_delegate()
        if d is None:
            return None
        return d.chromiumView_runOpenPanelAllowingMultiple_directories_(view, multiple, directories)

    @_sig(b"Z@:@@@")
    @_guarded(False)
    def chromiumView_allowPermission_forOrigin_(self, view, kind, origin):
        owner = self._owner
        if owner is None:
            return False
        return owner.allow_permission(str(kind or ""), _url_string(origin), self._id)

    @_sig(b"v@:@@@@?")
    def chromiumView_requestPermissions_forOrigin_completion_(self, view, kinds, origin, completion):
        # Answered later (D1750): the engine holds the page's request until
        # `completion` runs — never into Chromium with an exception, and
        # never left unanswered.
        def done(ok: bool) -> None:
            try:
                completion(bool(ok))
            except Exception:  # noqa: BLE001
                logger.exception("browser permission answer failed")
        try:
            owner = self._owner
            if owner is None:
                done(False)
                return
            owner.request_permissions([str(k) for k in (kinds or [])], _url_string(origin),
                                      self._id, done)
        except Exception:  # noqa: BLE001
            logger.exception("browser permission request failed")
            done(False)

    @_sig(b"v@:@@@?")
    def chromiumView_pickScreenSourceForOrigin_completion_(self, view, origin, completion):
        # A page's getDisplayMedia (D1785): the reader is asked and picks;
        # `completion(source, error)` runs exactly once, whatever happens.
        def done(source: str | None, error: str | None = None) -> None:
            try:
                completion(source or None, None if source else (error or "NotAllowedError"))
            except Exception:  # noqa: BLE001
                logger.exception("browser screen share answer failed")
        try:
            owner = self._owner
            if owner is None:
                done(None)
                return
            owner.pick_screen(_url_string(origin), self._id, done)
        except Exception:  # noqa: BLE001
            logger.exception("browser screen share request failed")
            done(None)

    @_sig(b"v@:@Z")
    @_guarded(None)
    def chromiumView_screenSharingDidChange_(self, view, sharing):
        owner = self._owner
        if owner is not None:
            owner.screen_sharing(self._id, bool(sharing))

    @_sig(b"v@:@Z")
    @_guarded(None)
    def chromiumView_cameraTracksDidChange_(self, view, live):
        # A page's camera tracks (the engine's shim): the camera told apart
        # from a screen share, both video to the engine (D1788).
        owner = self._owner
        if owner is not None:
            owner.camera_tracks(self._id, bool(live))

    @_sig(b"v@:@ZZ")
    @_guarded(None)
    def chromiumView_mediaAccessDidChangeVideo_audio_(self, view, video, audio):
        # The engine's own capture state (CefDisplayHandler::OnMediaAccessChange):
        # the tab's in-use marks (D1788).
        owner = self._owner
        if owner is not None:
            owner.media_access(self._id, bool(video), bool(audio))

    # ---- the right-click menu ---------------------------------------------------------

    @_sig(b"@@:@@@@@@")
    def chromiumView_titleForContextMenuItem_linkURL_imageURL_mediaURL_proposedTitle_(
            self, view, identifier, link, image, media, title):
        try:
            return bp.context_menu_title(
                str(identifier) if identifier else None, title,
                link_url=_url_string(link), image_url=_url_string(image),
                media_url=_url_string(media))
        except Exception:  # noqa: BLE001 — never lose the whole menu to one item
            logger.exception("browser context menu curation failed; keeping %s", identifier)
            return title

    # ---- the web page's own message: its icon or a video it cannot play, nothing else --

    @_sig(b"v@:@@@")
    @_guarded(None)
    def chromiumView_didReceiveScriptMessage_body_(self, view, name, body):
        owner = self._owner
        if owner is None or str(name) != bp.HANDLER_NAME:
            return
        text = str(body) if isinstance(body, str) else None
        href = bp.web_page_message(text)
        if href is not None:
            owner.view_icon(self._id, href)
        elif bp.web_media_message(text):
            owner.view_media(self._id)

    # ---- KVO: url, title, history and loading follow the page ---------------------------

    def observeValueForKeyPath_ofObject_change_context_(self, key, obj, change, ctx):
        owner = self._owner
        if owner is not None:
            owner.view_changed(self._id)


# ---- keys the shell owns -----------------------------------------------------------------

_monitor = None
_owners: "weakref.WeakSet[BrowserViews]" = weakref.WeakSet()
#: (profile, origin) whose remembered Allow the bar already pointed out this
#: run (D1788): the hint shows once per site and profile per launch.
_HINTED: set = set()


def _install_key_monitor() -> None:
    """One local monitor for the process, installed with the first window
    that turns browser tabs on. It TAKES only a key press that a
    `BrowserViews` claims (`takes_key`): its window is key, a web view of
    its has the keyboard, and the combo is one the host named. Every other
    key press and every mouse button going down passes through untouched —
    noted on its way (`note_input`): a press in a web page is what lets that
    page open a tab or start a download."""
    global _monitor
    if _monitor is not None:
        return

    def handler(event):
        try:
            owners = list(_owners)
            if int(event.type()) == _KEY_DOWN:
                for owner in owners:
                    if owner.takes_key(event):
                        return None
            for owner in owners:
                owner.note_input(event)
        except Exception:  # noqa: BLE001 — a press is never lost to this
            logger.debug("browser input monitor failed", exc_info=True)
        return event

    _monitor = NSEvent.addLocalMonitorForEventsMatchingMask_handler_(_INPUT_MASK, handler)


# ---- the views of one window ---------------------------------------------------------------

class BrowserViews:
    """The web views of one window's browser tabs, driven by its host
    document's messages (`message`)."""

    def __init__(self, manager, window) -> None:
        self.manager = manager
        self.window = window
        #: The host said hello: views may exist, and the window's external
        #: links open as tabs (`open_tab`).
        self.enabled = False
        self._views: dict[str, _Entry] = {}
        self._keys: frozenset[str] = frozenset()
        self._pending_keys: dict[int, object] = {}
        self._key_seq = 0
        self._popup_seq = 0
        # The hello being answered, and the recogniser's word it was told (D1810).
        # Asked now, so it is normally known by the time the page says hello.
        self._hello_n = 0
        self._hello_listen = False
        if _switch_on():
            bc.recogniser_runs()
        # A `load` asked for a view the next sync will make.
        self._first_loads: dict[str, str] = {}
        # A site's answers, by browser profile, origin and kind, as this
        # window heard them; both are also kept for good
        # (`browser_site_permissions`, D1750, D1788). The questions on screen, by
        # profile, origin and kinds, with every request waiting on each.
        self._permissions: dict[tuple[str | None, str, str], bool] = {}
        self._asking: dict[tuple, list] = {}
        # The macOS refusals already explained in this window, by kind.
        self._explained: set[str] = set()
        # What each view's page captures, by view id (D1788): the engine's
        # video / audio access, its screen share, and whether a camera was
        # granted since its video last went off (a share is video too).
        self._capture: dict[str, dict] = {}
        # A screen-share question is up (D1785): one at a time per window.
        self._screen_asking = False
        # A `focus` the host asked for that could not be given yet: the
        # view's browser was not up, or it was not on screen (`_settle`).
        self._focus_pending: str | None = None
        # The view of the browser tab the window shows, as the host's last
        # `sync` said: on screen even while its picture or the host's UI
        # stands in for it (its box is hidden then). None: no browser tab.
        self._front: str | None = None
        _owners.add(self)

    # ---- the host document's messages ----------------------------------------------

    def message(self, body) -> None:
        msg = bp.parse_message(str(body) if isinstance(body, str) else None)
        if msg is None:
            logger.debug("browser message dropped")
            return
        op = msg["op"]
        if op == "hello" and not getattr(self.window, "workspace_host", False):
            # Only a workspace host has browser tabs (its page says "host"
            # before its hello): any other top document asking is refused,
            # and loses what an earlier host of this window had.
            logger.info("browser hello from a window that is no workspace host: refused")
            op = "bye"
        if op == "hello" and not _switch_on():
            op = "bye"   # Browser is off: none here, whatever the page says (D1803)
        if op == "hello":
            # A new host document: whatever an earlier one of this window
            # showed is gone with it.
            self.close_all()
            self.enabled = True
            self._keys = frozenset(msg["keys"])
            _install_key_monitor()
            self._say_hello()
            return
        if op == "bye":
            self.close_all()
            self.enabled = False
            self._keys = frozenset()
            return
        if not self.enabled:
            return
        if op == "sync":
            self._sync(msg)
        elif op == "nav":
            self._nav(msg)
        elif op == "focus":
            self._focus(msg["id"])
        elif op == "external":
            from fused_render.mac_window import _open_external

            _open_external(msg["url"])
        elif op == "devtools":
            entry = self._views.get(msg["id"])
            if entry is not None:
                entry.view.showDevTools()
        elif op == "shot":
            self._shot(msg["id"], msg["n"])
        elif op == "pick":
            self._pick(msg)
        elif op == "key":
            self._key_answer(msg["n"], msg["handled"])
        elif op == "listen":
            self._listen(msg["id"], msg["on"])
        elif op == "perm":
            self._perm(msg)

    def _say_hello(self) -> None:
        """The answer to `hello`, with what this host can do here (D1810 /
        SPEC BT-36). Whether a recogniser runs is asked off the main thread:
        said at once as last known, and again only if the answer differs."""
        from PyObjCTools import AppHelper

        self._hello_n += 1
        turn = self._hello_n
        said = bc.recogniser_runs(
            then=lambda now: AppHelper.callAfter(self._recogniser_known, turn, now))
        self._emit_hello(said)

    def _recogniser_known(self, turn: int, now: bool) -> None:
        if self.enabled and turn == self._hello_n and now != self._hello_listen:
            self._emit_hello(now)

    def _emit_hello(self, recogniser: bool) -> None:
        from fused_render import browser_drive

        self._hello_listen = recogniser
        caps = bc.host_caps(bc.CHROMIUM, drive=browser_drive.available() is None,
                            recogniser=recogniser)
        self._emit(bp.hello_event(self._profiles_ready(), True, caps))

    def _listen(self, vid: str, on: bool) -> None:
        """The tab bar's Listen switch (D1781 / SPEC BT-26): the person turns
        Claude's listening on or off for this tab. A refusal (the preference
        off, no page) is told back to the bar as an error line."""
        from fused_render import browser_listen

        if not on:
            if not browser_listen.stop(self, vid, "off"):
                self._emit(bp.listen_event(vid, "off"))
            return
        out = browser_listen.start(self, vid, by="person")
        if out.get("error"):
            self._emit(bp.listen_event(vid, "error", out["error"]))

    def _sync(self, msg: dict) -> None:
        window = self.window
        host = window.webview if window is not None else None
        if host is None or window.ns is None:
            return
        bounds = host.bounds()
        factor = bp.scale_factor(msg["dpr"], window.ns.backingScaleFactor()) if msg["dpr"] else 1.0
        wanted = set()
        for spec in msg["views"]:
            entry = self._views.get(spec["id"])
            if entry is None:
                if bp.is_native_id(spec["id"]):
                    # A popup's view the host wants to adopt, and it is gone
                    # (the popup closed itself before its tab was ready):
                    # never made again — the page would load once more,
                    # without its opener. The tab closes instead.
                    self._emit({"type": "close", "id": spec["id"]})
                    continue
                entry = self._create(
                    spec["id"], self._first_loads.pop(spec["id"], None) or spec["url"],
                    spec.get("profile"))
                if entry is None:
                    continue
            entry.chat = spec.get("chat")
            # The host knows it now: no longer a popup waiting for its tab.
            adopted = entry.deadline is not None
            entry.deadline = None
            wanted.add(entry.id)
            self._place(entry, spec, factor, bounds.size.width, bounds.size.height)
            if adopted:
                self._retell(entry)
        self._front = msg.get("front")
        now = time.monotonic()
        for vid in [v for v in self._views if v not in wanted]:
            deadline = self._views[vid].deadline
            if deadline is None or deadline < now:
                self._close(vid)
        window.sync_nav_buttons()

    @staticmethod
    def _profiles_on() -> bool:
        """Does the engine keep browser profiles apart (D1741)? An older
        engine does not: every tab then uses the global store."""
        from fused_render.chromium import mac as chromium_mac

        try:
            return bool(chromium_mac.profiles_supported())
        except Exception:  # noqa: BLE001 — unknown means "no profiles"
            logger.debug("browser profiles probe failed", exc_info=True)
            return False

    @classmethod
    def _profiles_ready(cls) -> bool:
        """`hello.profiles` (D1741): the engine keeps profiles apart AND the
        Browser tabs switch is on AND a default profile exists — a cheap
        lookup (`browser_profiles.engine_ready`), never a reconcile here."""
        if not cls._profiles_on():
            return False
        try:
            from fused_render.shell import browser_profiles

            return bool(browser_profiles.engine_ready())
        except Exception:  # noqa: BLE001 — unknown means "no profiles"
            logger.debug("browser profiles lookup failed", exc_info=True)
            return False

    def _create(self, vid: str, url: str | None, profile: str | None = None,
                store=_RESOLVE) -> _Entry | None:
        """A web view of browser profile ``profile`` (None: the default
        one), its store resolved here — or ``store`` as given (a popup: its
        opener's). A store that cannot be had is no view, never the global
        store in its place."""
        from fused_render import chromium
        from fused_render.chromium import mac as chromium_mac

        window = self.window
        host, ns = window.webview, window.ns
        try:
            if store is _RESOLVE:
                store = chromium.profile_store(profile) if self._profiles_on() else None
            clip = _BrowserClip.alloc().initWithFrame_(NSMakeRect(0, 0, 16, 16))
            clip.setWantsLayer_(True)
            clip.setHidden_(True)
            view = chromium_mac.make_view(clip.bounds(), store or None)
            view.setAutoresizingMask_(_WIDTH_HEIGHT_SIZABLE)
            delegate = _BrowserDelegate.alloc().initWithOwner_viewId_(self, vid)
            view.setDelegate_(delegate)
            for key in _KVO_KEYS:
                view.addObserver_forKeyPath_options_context_(
                    delegate, key, NSKeyValueObservingOptionNew, None)
            # The framework's view makes itself first responder as it lands
            # in a window — and again when its browser comes up, a moment
            # later. Who has the keyboard is the host's call (`focus`): the
            # responder from before is put back now and then (`_settle`).
            keeper = ns.firstResponder()
            clip.addSubview_(view)
            host.addSubview_(clip)
            if keeper is not None and ns.firstResponder() is not keeper:
                ns.makeFirstResponder_(keeper)
        except Exception:  # noqa: BLE001 — a tab without its page, never a dead window
            logger.exception("browser view %s failed to build", vid)
            return None
        entry = _Entry(vid, clip, view, delegate, profile, store or None)
        entry.keeper = keeper
        self._views[vid] = entry
        # The call registry from the first document on (D1786), only while
        # listening is offered: dormant until this tab listens.
        from fused_render import browser_listen

        browser_listen.prime(self, vid)
        if url:
            self._load(entry, url)
        logger.info("browser view %s opened (%s)", vid, bp.host_of(url) or "blank")
        return entry

    def _load(self, entry: _Entry, url: str) -> None:
        target = NSURL.URLWithString_(url)
        if target is None:
            self._emit(bp.fail_event(entry.id, url, 0, "The address is not valid"))
            return
        entry.asked = url
        entry.view.loadRequest_(NSURLRequest.requestWithURL_(target))

    def _place(self, entry: _Entry, spec: dict, factor: float, width: float, height: float) -> None:
        clip = entry.clip
        frame = bp.view_frame(spec["rect"], factor, width, height)
        if frame is None:
            self._hide(entry)
            return
        resized = entry.frame is None or entry.frame[2:] != frame[2:]
        if entry.frame != frame:
            clip.setFrame_(NSMakeRect(*frame))
            entry.frame = frame
        entry.last_frame = frame
        holes = bp.local_holes(frame, spec["holes"], factor)
        if holes != entry.holes or resized:
            entry.holes = holes
            self._mask(entry)
        clip.fr_holes = holes
        clip.fr_block = bool(spec["block"])
        self._dim(entry, spec["dim"])
        if entry.backstage:
            entry.backstage = False
            clip.setAlphaValue_(1.0)
            self._settle(entry)
        elif clip.isHidden():
            clip.setHidden_(False)
            self._settle(entry)

    def _hide(self, entry: _Entry) -> None:
        """Off screen (its tab is not the shown one, its page failed to
        load, the host document is reloading). AppKit takes the keyboard
        from a view it hides and gives it to nobody: every key would then
        skip the shell — ⌘W would close the window, not the tab — so the
        shell's own page takes it."""
        clip = entry.clip
        entry.frame = None
        if clip.isHidden() or entry.backstage:
            return
        had_keyboard = self._holds_keyboard(entry)
        if entry.awake:
            self._backstage(entry)
        else:
            clip.setHidden_(True)
        if had_keyboard:
            self._focus(None)

    def _backstage(self, entry: _Entry) -> None:
        """Off screen but awake (`_Entry.awake`): the box stays in the window,
        unhidden, fully transparent and blind to the pointer, in the browser
        slot's place (the shown tab's frame, else its own last one) so the
        page keeps its size."""
        clip = entry.clip
        shown = next((e for e in self._views.values() if e is not entry and e.frame is not None), None)
        frame = shown.frame if shown is not None else entry.last_frame
        if frame is not None:
            clip.setFrame_(NSMakeRect(*frame))
        elif self.window is not None and self.window.webview is not None:
            clip.setFrame_(self.window.webview.bounds())
        clip.fr_block = True
        clip.fr_holes = []
        entry.backstage = True
        clip.setAlphaValue_(0.0)
        if clip.isHidden():
            clip.setHidden_(False)

    def keep_awake(self, vid: str, on: bool) -> None:
        """A chat's browser tools start (``on``) or end a stretch on view
        ``vid`` (D1745): while on, the view is never hidden, only put
        backstage; once off, a backstage view is hidden again. A view the
        reader is shown is left as it is. Main thread."""
        entry = self._views.get(vid)
        if entry is None or entry.awake == bool(on):
            return
        entry.awake = bool(on)
        if on:
            if entry.frame is None:
                self._backstage(entry)
        elif entry.backstage:
            entry.backstage = False
            entry.clip.setHidden_(True)
            entry.clip.setAlphaValue_(1.0)

    def _mask(self, entry: _Entry) -> None:
        """Cut ``entry.holes`` out of the box's layer: one path, the box's
        rectangle plus the UNION of the holes under the even-odd rule (holes
        added one by one would paint the page back wherever two overlap)."""
        import Quartz

        layer = entry.clip.layer()
        if layer is None:
            return
        Quartz.CATransaction.begin()
        Quartz.CATransaction.setDisableActions_(True)
        try:
            if not entry.holes:
                layer.setMask_(None)
                entry.mask = None
                return
            _x, _y, width, height = entry.frame
            path = Quartz.CGPathCreateMutable()
            Quartz.CGPathAddRect(path, None, Quartz.CGRectMake(0, 0, width, height))
            unite = getattr(Quartz, "CGPathCreateCopyByUnioningPath", None)
            union = None
            for x, y, w, h, r in entry.holes:
                piece = Quartz.CGPathCreateWithRoundedRect(Quartz.CGRectMake(x, y, w, h), r, r, None)
                if union is None:
                    union = piece
                elif unite is not None:
                    union = unite(union, piece, False)
                else:  # before macOS 13: no path algebra
                    Quartz.CGPathAddPath(path, None, piece)
            if union is not None:
                Quartz.CGPathAddPath(path, None, union)
            mask = entry.mask
            if mask is None:
                mask = entry.mask = Quartz.CAShapeLayer.layer()
                mask.setFillRule_(Quartz.kCAFillRuleEvenOdd)
            mask.setFrame_(Quartz.CGRectMake(0, 0, width, height))
            mask.setPath_(path)
            layer.setMask_(mask)
        finally:
            Quartz.CATransaction.commit()

    def _dim(self, entry: _Entry, colour) -> None:
        dim = entry.dim
        if colour is None:
            if dim is not None and not dim.isHidden():
                dim.setHidden_(True)
            return
        import Quartz

        if dim is None:
            dim = entry.dim = _BrowserDim.alloc().initWithFrame_(entry.clip.bounds())
            dim.setWantsLayer_(True)
            dim.setAutoresizingMask_(_WIDTH_HEIGHT_SIZABLE)
            entry.clip.addSubview_positioned_relativeTo_(dim, _ABOVE, None)
        r, g, b, a = colour
        Quartz.CATransaction.begin()
        Quartz.CATransaction.setDisableActions_(True)
        dim.layer().setBackgroundColor_(Quartz.CGColorCreateGenericRGB(r / 255, g / 255, b / 255, a))
        Quartz.CATransaction.commit()
        dim.setFrame_(entry.clip.bounds())
        if dim.isHidden():
            dim.setHidden_(False)

    def _nav(self, msg: dict) -> None:
        entry = self._views.get(msg["id"])
        if entry is None:
            if msg["do"] == "load" and not bp.is_native_id(msg["id"]):
                # Asked a frame before the sync that makes the view (a page
                # that loads as it mounts): that address is its first page.
                if len(self._first_loads) >= 16:
                    self._first_loads.clear()
                self._first_loads[msg["id"]] = msg["url"]
            return
        do, view = msg["do"], entry.view
        if do == "load":
            self._load(entry, msg["url"])
        elif do == "back":
            view.goBack()
        elif do == "forward":
            view.goForward()
        elif do == "reload":
            view.reload()
        elif do == "stop":
            view.stopLoading()
        elif do in ("zoom_in", "zoom_out"):
            self._zoom(entry, 1 if do == "zoom_in" else -1)

    def _zoom(self, entry: _Entry, step: int, dry: bool = False) -> bool:
        """One step of page zoom on ``entry``'s view; True when it zoomed
        (``dry``: would zoom, nothing done). An engine built before
        `zoomIn` / `zoomOut` has no zoom: the press does nothing. Nor does it
        on a page of the app's own host (127.0.0.1): Chromium keeps the level
        per host, so the app's own pages, in every window, would zoom with it
        and stay zoomed across launches."""
        sel = b"zoomIn" if step > 0 else b"zoomOut"
        view = entry.view
        if not view.respondsToSelector_(sel):
            return False
        page = bp.host_of(self._url_of(view) or entry.asked)
        own = bp.host_of(self._url_of(self.window.webview if self.window is not None else None))
        if not page or page == own:
            return False
        if not dry:
            getattr(view, sel.decode())()
        return True

    def zoom_keyboard_view(self, step: int, dry: bool = False) -> bool:
        """View → Zoom In / Zoom Out (BT-12): a step of zoom on the web view
        that has the keyboard; False (nothing done) when none has it or it
        cannot zoom. The menu only sees a press the web page let through:
        the engine hands a key equivalent the page did not use to the main
        menu (CEF's native Mac delegate), so a site's own ⌘+ / ⌘− comes
        first, as in Chrome."""
        if not self.enabled:
            return False
        holder = next((e for e in self._views.values() if self._holds_keyboard(e)), None)
        return holder is not None and self._zoom(holder, step, dry)

    @staticmethod
    def _url_of(view) -> str | None:
        """The address ``view`` shows, or None (no view, none yet)."""
        try:
            return _url_string(view.URL()) if view is not None else None
        except Exception:  # noqa: BLE001 — a view going away
            return None

    def _shot(self, vid: str, n: int) -> None:
        """A picture of view ``vid`` as it is now, answered with a `shot`
        event (`bp.shot_event`): its page shows it in the view's place while
        a comment round is on, so the round's clicks land on the app's own
        document (D1708). Always answered — ``data`` None when there is no
        picture (no such view, off screen, an engine without DevTools)."""
        entry = self._views.get(vid)
        from fused_render.canvas_layout_shot_mac import DEVTOOLS_SEL, _register_metadata

        view = entry.view if entry is not None else None
        if view is None or not entry.on_screen() or not view.respondsToSelector_(DEVTOOLS_SEL):
            self._emit(bp.shot_event(vid, n, None, "no view"))
            return

        def answered(result_json, error):
            # Inside the engine's callback: an exception here would end the app.
            try:
                self._emit(bp.shot_event(vid, n, result_json, error))
            except Exception:  # noqa: BLE001
                logger.debug("browser view %s: picture not delivered", vid, exc_info=True)

        try:
            _register_metadata()
            view.callDevToolsMethod_paramsJSON_completionHandler_(
                "Page.captureScreenshot", '{"format": "png"}', answered)
        except Exception:  # noqa: BLE001 — the page stays live
            logger.debug("browser view %s: picture failed", vid, exc_info=True)
            self._emit(bp.shot_event(vid, n, None, "failed"))

    def _pick(self, msg: dict) -> None:
        """The element of view ``msg['id']`` at a point, answered with a
        `pick` event (`bp.pick_event`; ``el`` None when there is none): the
        comment round on the view's picture (BT-13) makes an element note of
        it, or a spot when there is no answer. Runs the pick script through
        DevTools' `Runtime.evaluate` in the page's top frame; the view is
        hidden behind that picture meanwhile, and its document still answers."""
        vid, n = msg["id"], msg["n"]
        entry = self._views.get(vid)
        from fused_render.canvas_layout_shot_mac import DEVTOOLS_SEL, _register_metadata

        view = entry.view if entry is not None else None
        if view is None or not view.respondsToSelector_(DEVTOOLS_SEL):
            self._emit(bp.pick_event(vid, n, None))
            return

        def answered(result_json, error):
            # Inside the engine's callback: an exception here would end the app.
            try:
                value = bp.devtools_value(result_json) if error is None else None
                self._emit(bp.pick_event(vid, n, value))
            except Exception:  # noqa: BLE001
                logger.debug("browser view %s: pick not delivered", vid, exc_info=True)

        try:
            _register_metadata()
            params = json.dumps({
                "expression": bp.pick_script(msg["x"], msg["y"], msg["w"]),
                "returnByValue": True,
            })
            view.callDevToolsMethod_paramsJSON_completionHandler_("Runtime.evaluate", params, answered)
        except Exception:  # noqa: BLE001 - the page falls back to a spot
            logger.debug("browser view %s: pick failed", vid, exc_info=True)
            self._emit(bp.pick_event(vid, n, None))

    def _focus(self, vid: str | None) -> None:
        window = self.window
        ns = window.ns if window is not None else None
        self._focus_pending = None
        if ns is None or window.webview is None:
            return
        if vid is None:
            target = _key_view(window.webview, skip_boxes=True)
        else:
            entry = self._views.get(vid)
            if entry is not None:
                entry.keeper = None
            target = (None if entry is None or not entry.on_screen()
                      else _key_view(entry.view))
            if target is None:
                # Not made yet (a new tab's page asks for the keyboard a
                # frame before its first `sync`), its browser not up yet (it
                # comes a moment after the view), or not on screen: given
                # when it is (`_settle`).
                self._focus_pending = vid
                return
        if target is not None and ns.firstResponder() is not target:
            ns.makeFirstResponder_(target)

    def _settle(self, entry: _Entry) -> None:
        """A view's browser came up, or the view came on screen: the
        keyboard goes where the host last said. Asked for this view and not
        given yet: given now. Not asked for, and the view took it by itself
        (the framework does, when the browser is created): back to whoever
        had it."""
        if self._focus_pending == entry.id:
            self._focus(entry.id)
            return
        keeper = entry.keeper
        if keeper is None or not self._holds_keyboard(entry):
            return
        ns = self.window.ns if self.window is not None else None
        if ns is None:
            return
        given = False
        try:
            if keeper is ns or (hasattr(keeper, "window") and keeper.window() is ns):
                given = bool(ns.makeFirstResponder_(keeper))
        except Exception:  # noqa: BLE001 — the old responder is gone
            given = False
        if not given:
            self._focus(None)

    # ---- what the views report ------------------------------------------------------

    def _emit(self, detail: dict) -> bool:
        """Hand ``detail`` to the host document. False when it could not be
        handed over (the host's view is gone, the call raised)."""
        window = self.window
        host = window.webview if window is not None else None
        if host is None:
            return False
        try:
            host.evaluateJavaScript_completionHandler_(bp.event_script(detail), None)
            return True
        except Exception:  # noqa: BLE001 — the host document is going away
            logger.debug("browser event not delivered", exc_info=True)
            return False

    def view_changed(self, vid: str) -> None:
        """KVO fired (several keys change in one turn of a navigation): one
        `state` event per run loop turn, and only when something differs."""
        entry = self._views.get(vid)
        if entry is None or entry.queued:
            return
        entry.queued = True
        from PyObjCTools import AppHelper

        AppHelper.callAfter(self._flush_state, vid)

    def _flush_state(self, vid: str) -> None:
        entry = self._views.get(vid)
        if entry is None:
            return
        entry.queued = False
        view = entry.view
        try:
            loading = bool(view.isLoading())
            state = bp.state_event(
                vid, _url_string(view.URL()), str(view.title() or ""), loading,
                view.canGoBack(), view.canGoForward())
        except Exception:  # noqa: BLE001 — the view is closing
            return
        if state != entry.last_state:
            entry.last_state = state
            self._emit(state)
        url_now = state["url"]
        if url_now and url_now != entry.recent_url:
            if entry.recent and entry.recent[-1].get("how") != "nav" and entry.drive_dialogs is None:
                entry.recent.append({"how": "nav"})  # a move the person's action made
                del entry.recent[:-PERSON_LOG_MAX]
            entry.recent_url = url_now
        if learning_on():
            self._visit_page(entry, url_now, state.get("title") or "")
        elif entry.visit is not None:
            entry.visit = None
        if (entry.watched and entry.drive_dialogs is None and url_now and url_now != entry.logged_url
                and entry.person_log):
            # A move the reader caused (their press or key came first; a page's
            # own redirect with nobody pressing is not theirs). Redirects that
            # follow it move the same entry on.
            if entry.person_log[-1].get("how") == "nav":
                entry.person_log[-1]["url"] = url_now
            else:
                self._append_person(entry, {"how": "nav", "url": url_now})
            entry.logged_url = url_now
        if url_now and (entry.drive_dialogs is not None or not entry.watched):
            entry.logged_url = url_now
        self._settle(entry)
        done = entry.was_loading and not loading
        if done:
            # A page has loaded: its browser is long up, so the keyboard is
            # nobody's to put back any more.
            entry.keeper = None
        # Ask the page for its icon (`web_page_message`) when the view is on
        # a new address — its document is the view's from then on — and once
        # more when it has loaded (an icon a script set late).
        url = state["url"]
        if bp.is_web_url(url) and (done or url != entry.probed):
            if url != entry.probed:
                # Another address: its icon is told afresh even when it is
                # the one the last page had (two hosts sharing one icon — the
                # host's page drops a site's icon on leaving the site), and
                # what is counted per page starts over.
                entry.icon = None
                entry.icon_budget = ICON_REPORTS
                entry.free_download = True
                entry.dialogs = 0
                entry.muted = False
                entry.media_told = False
            entry.probed = url
            try:
                view.evaluateJavaScript_completionHandler_(bp.FAVICON_SCRIPT, None)
                # …and the media probe: the bar's line for a video the engine
                # cannot play (the probe runs once per document).
                view.evaluateJavaScript_completionHandler_(bp.MEDIA_SCRIPT, None)
            except Exception:  # noqa: BLE001
                logger.debug("icon probe failed", exc_info=True)
        entry.was_loading = loading
        if self.window is not None:
            self.window.sync_nav_buttons()

    def _retell(self, entry: _Entry) -> None:
        """A tab's page just adopted this view (a popup): everything the
        view reported before the page existed went to nobody, so its address,
        title, icon and any failure are told again."""
        entry.last_state = None
        self.view_changed(entry.id)
        if entry.icon:
            # Already checked when the page reported it: told again as it
            # is, not counted against the page's reports.
            self._emit({"type": "icon", "id": entry.id, "href": entry.icon})
        held, entry.held = entry.held, None
        if held:
            self._emit(held)

    def view_media(self, vid: str) -> None:
        """A page's word that a video of its cannot play here (`MEDIA_SCRIPT`):
        told to the host once per address, for the bar's line."""
        entry = self._views.get(vid)
        if (entry is None or entry.media_told or entry.deadline is not None
                or not bp.is_web_url(self._url_of(entry.view))):
            return
        entry.media_told = True
        self._emit({"type": "media", "id": vid})

    def view_icon(self, vid: str, href: str) -> None:
        """A page's word on where its icon is — a few per address (a page
        cannot make the shell fetch a stream of addresses), and never one on
        the app's own server (the shell would GET it as itself)."""
        entry = self._views.get(vid)
        if entry is None or entry.icon == href or entry.icon_budget <= 0:
            return
        if window_policy.classify(href, self.manager.port) == "app":
            return
        entry.icon_budget -= 1
        entry.icon = href
        self._emit({"type": "icon", "id": vid, "href": href})

    def view_failed(self, vid: str, code: int, url: str | None, text: str) -> None:
        entry = self._views.get(vid)
        if entry is None or code == bp.ERR_ABORTED:
            return
        logger.info("browser view %s: load failed (%s %s)", vid, code, text)
        entry.failed = {"code": int(code) if isinstance(code, int) else 0, "text": str(text or "")[:200]}
        self._tell(entry, bp.fail_event(vid, url, code, text))

    def view_crashed(self, vid: str) -> None:
        entry = self._views.get(vid)
        if entry is not None:
            logger.warning("browser view %s: renderer died", vid)
            self._tell(entry, {"type": "crash", "id": vid})

    def _tell(self, entry: _Entry, detail: dict) -> None:
        """A failure or a crash: to the view's page — kept for it while the
        view still waits for its tab (`_retell`)."""
        if entry.deadline is not None:
            entry.held = detail
        else:
            self._emit(detail)

    def view_wants_close(self, vid: str) -> None:
        """The page called `window.close()` (Chromium only lets a page close
        a window a script opened), or a popup was abandoned before it
        loaded: the host closes the tab; a view it never adopted goes now."""
        entry = self._views.get(vid)
        if entry is None:
            return
        if entry.deadline is not None:
            self._close(vid)
        self._emit({"type": "close", "id": vid})

    # ---- new tabs asked for from the native side ---------------------------------------

    def open_tab(self, url: str | None, source: str | None = None) -> bool:
        """Open ``url`` as a new browser tab of this window: asked by the
        app's own page (``source`` None — its links are the reader's), or by
        web view ``source`` (a ⌘-click, a `target=_blank` link), which needs
        a press of the reader's in that page first (`_spend_press`). False
        when no tab is asked for: the caller does what it did before."""
        if not self.enabled or not bp.is_web_url(url):
            return False
        if source is not None and not self._spend_press(source):
            logger.info("browser view %s: a tab without a press refused", source)
            return False
        # Not handed over: the caller opens the link where it did before.
        return self._emit(bp.open_event(url, None, source, self._profile_of(source)))

    def _profile_of(self, vid: str | None) -> str | None:
        entry = self._views.get(vid) if vid is not None else None
        return entry.profile if entry is not None else None

    def popup(self, source: str, url: str | None):
        """A web page's `window.open` / `target=_blank`: the view for it,
        made now so the opener keeps its handle, and a tab asked of the host
        (which adopts the view by its id); None for no popup — a scheme no
        tab shows, a page nobody pressed anything in (the popup blocker this
        engine does not have), or too many waiting already."""
        if not self.enabled or bp.popup_action(url) != "tab":
            return None
        now = time.monotonic()
        waiting = sum(1 for e in self._views.values()
                      if e.deadline is not None and e.deadline >= now)
        if waiting >= MAX_WAITING_POPUPS or len(self._views) >= MAX_VIEWS_FOR_POPUPS:
            logger.info("browser view %s: popup refused (%s views, %s waiting)",
                        source, len(self._views), waiting)
            return None
        if not self._spend_press(source):
            logger.info("browser view %s: popup without a press refused", source)
            return None
        self._popup_seq += 1
        vid = f"p{self._popup_seq}"
        # The popup lives in its opener's profile: CEF puts its browser in
        # the opener's request context, and the view holds that same store.
        opener = self._views.get(source)
        profile = opener.profile if opener is not None else None
        entry = self._create(vid, None, profile, opener.store if opener is not None else _RESOLVE)
        if entry is None:
            # No view could be made: a plain tab on the address instead.
            if bp.is_web_url(url):
                self._emit(bp.open_event(url, None, source, profile))
            return None
        entry.deadline = now + ADOPT_TTL_S
        from PyObjCTools import AppHelper

        AppHelper.callLater(ADOPT_TTL_S + 1.0, self._reap, vid)
        self._emit(bp.open_event(url, vid, source, profile))
        return entry.view

    def _reap(self, vid: str) -> None:
        entry = self._views.get(vid)
        if entry is not None and entry.deadline is not None and entry.deadline < time.monotonic():
            logger.info("browser view %s: no tab adopted it", vid)
            self._close(vid)

    # ---- the reader's presses -------------------------------------------------------------

    def note_input(self, event) -> None:
        """A key press or a mouse button going down, on its way to wherever
        it goes (the monitor never keeps it): when it lands in a web view of
        this window, that page may open one tab or start a download for a
        moment (`browser_policy.activated`). A press in a hole is the
        shell's, not the page's (`_BrowserClip.hitTest_`)."""
        window = self.window
        ns = window.ns if window is not None else None
        if ns is None or not self._views:
            return
        target = event.window()
        if target is None or target.windowNumber() != ns.windowNumber():
            return
        kind = int(event.type())
        if kind == _KEY_DOWN:
            entry = next((e for e in self._views.values() if self._holds_keyboard(e)), None)
        else:
            content = ns.contentView()
            hit = content.hitTest_(event.locationInWindow()) if content is not None else None
            entry = self._entry_of(hit)
        if entry is None:
            return
        now = time.monotonic()
        entry.touched = now
        if kind == _RIGHT_DOWN:
            entry.menu_until = now + bp.MENU_ACTIVATION_S
        if entry.watched or learning_on():
            self._log_person(entry, event, kind)
        elif kind != _KEY_DOWN or int(event.keyCode()) in (36, 76):
            # The quick actions read only clicks and an Enter (D1748).
            self._log_person(entry, event, kind)

    def _log_person(self, entry: _Entry, event, kind: int) -> None:
        """Describe what the reader's press or key landed on, in the page, for
        the chat that drives this view (`take_person_log`). Never what is
        typed. Main thread; the page answers on a later turn."""
        from fused_render.canvas_layout_shot_mac import DEVTOOLS_SEL, _register_metadata

        view = entry.view
        if not view.respondsToSelector_(DEVTOOLS_SEL):
            return
        if kind == _KEY_DOWN:
            flags = int(event.modifierFlags())
            if flags & (1 << 20) or flags & (1 << 18):  # ⌘ / ⌃ combos: shortcuts, not typing
                return
            code = int(event.keyCode())
            key = {36: "Enter", 76: "Enter", 48: "Tab", 53: "Escape"}.get(code)
            if code in (123, 124, 125, 126):
                return  # arrows move, they do not type
            expr = "(%s)(document.activeElement, %s)" % (_DESCRIBE_FN, json.dumps("key:" + key if key else "type"))
        else:
            p = entry.clip.convertPoint_fromView_(event.locationInWindow(), None)
            expr = "(%s)(document.elementFromPoint(%f, %f), 'click')" % (_DESCRIBE_FN, float(p.x), float(p.y))

        def answered(result_json, error):
            # Inside the engine's callback: never raise here.
            try:
                if error is None:
                    val = (json.loads(result_json or "{}").get("result") or {}).get("value")
                    if isinstance(val, dict):
                        if val.get("how") == "click" or val.get("how") == "key:Enter":
                            entry.recent.append(val)
                            del entry.recent[:-PERSON_LOG_MAX]
                        if entry.watched:
                            self._append_person(entry, val)
                        if learning_on():
                            self._visit_step(entry, val)
            except Exception:  # noqa: BLE001
                logger.debug("browser view %s: person's action not described", entry.id, exc_info=True)

        try:
            _register_metadata()
            view.callDevToolsMethod_paramsJSON_completionHandler_(
                "Runtime.evaluate", json.dumps({"expression": expr, "returnByValue": True}), answered)
        except Exception:  # noqa: BLE001 — the page stays live
            logger.debug("browser view %s: describing a press failed", entry.id, exc_info=True)

    @staticmethod
    def _append_person(entry: _Entry, item: dict) -> None:
        log = entry.person_log
        if log and log[-1] == item and item.get("how") == "type":
            return  # one "typed in" per field run
        log.append(item)
        del log[:-PERSON_LOG_MAX]

    def _entry_of(self, view) -> _Entry | None:
        """The web view of this window ``view`` is inside, or None."""
        boxes = {id(e.clip): e for e in self._views.values()}
        for _ in range(64):
            if view is None or not hasattr(view, "superview"):
                return None
            if isinstance(view, _BrowserClip):
                return boxes.get(id(view))
            view = view.superview()
        return None

    def _spend_press(self, vid: str) -> bool:
        """May web view ``vid`` open a tab now? Yes once per press of the
        reader's in it: the press is spent."""
        entry = self._views.get(vid)
        if entry is None:
            return False
        now = time.monotonic()
        if bp.activated(now, entry.tool_press, 0.0):
            # The chat's own click (D1745): its press is spent, the reader's kept.
            entry.tool_press = 0.0
            return True
        if not bp.activated(now, entry.touched, entry.menu_until):
            return False
        entry.touched = 0.0
        entry.menu_until = 0.0
        return True

    def download_allowed(self, vid: str) -> bool:
        """May web view ``vid`` save a file into ~/Downloads now? One the
        reader pressed for, and one per page nobody pressed for (a link that
        answers with a file after a redirect). The engine's own limiter on
        repeated downloads is switched off for the app's pages
        (FRCefApp.cc), so this is the one that stands for a web page."""
        entry = self._views.get(vid)
        if entry is None:
            return False
        if (entry.touched > 0 and entry.touched != entry.download_press
                and 0 <= time.monotonic() - entry.touched <= bp.DOWNLOAD_INPUT_S):
            # One download per press (the press itself stays good for the
            # tab it may open).
            entry.download_press = entry.touched
            return True
        if entry.free_download:
            entry.free_download = False
            return True
        logger.info("browser view %s: a download nobody pressed for refused", vid)
        return False

    # ---- dialogs ------------------------------------------------------------------------

    def dialog_caught(self, vid: str, kind: str, text) -> bool | None:
        """A page dialog of ``vid`` while the chat's browser tools hold it
        (`catch_dialogs`): recorded and answered — True OK, False cancel;
        None when they do not hold it (the reader's dialog). Main thread."""
        entry = self._views.get(vid)
        held = entry.drive_dialogs if entry is not None else None
        if held is None:
            return None
        ok = kind == "alert" or bool(held["accept"])
        held["seen"].append({"kind": kind, "text": str(text)[:300], "answer": "ok" if ok else "cancel"})
        return ok

    # ---- "Learn from my browsing" (D1747) ----------------------------------------------

    def _visit_page(self, entry: _Entry, url: str, title: str) -> None:
        """The tab is on ``url``: a step of the site visit it is in, or the end
        of that visit and the start of another (a sign-in host is one step of
        the visit it interrupts, never a visit of its own)."""
        from fused_render import browser_watch as bw

        if not url or entry.drive_dialogs is not None:
            return  # no page yet, or the chat's tools moving it: not the person's
        title = bw.page_title(url, title)
        if bw.is_signin(url):
            held = entry.visit
            host = bp.host_of(url) or "a sign-in page"
            if held is not None and host not in held["signed"]:
                held["signed"].add(host)
                self._visit_add(entry, {"how": "signin", "host": host, "page": {"url": bw.scrub_url(url), "title": ""}})
            return
        site = bw.site_of(url)
        if not site:
            return
        held = entry.visit
        if held is not None and held["site"] != site:
            self._end_visit(entry)
            held = None
        if held is None:
            held = entry.visit = {"site": site, "steps": [], "signed": set(), "first_title": title or "",
                                  "start": time.monotonic(), "last_at": time.monotonic(), "acted": False}
            self._arm_sweep()
        if title and not held["first_title"]:
            held["first_title"] = title
        page = {"url": bw.scrub_url(url), "title": title}
        steps = held["steps"]
        last = steps[-1] if steps else None
        if last is not None and last.get("how") == "nav" and last.get("raw") == url:
            if title:
                last["page"]["title"] = title
            return
        now = time.monotonic()
        if (last is not None and last.get("how") == "nav" and not held["acted"]
                and now - last.get("at", 0.0) < 2.0):
            last.update({"raw": url, "page": page, "at": now})  # a redirect right after the move
            return
        held["acted"] = False
        self._visit_add(entry, {"how": "nav", "raw": url, "page": page, "at": now})

    def _visit_step(self, entry: _Entry, item: dict) -> None:
        """One of the person's own actions, with the page it happened on: a
        step of the visit to that page's site (one held for another site,
        the tab having moved while the chat's tools held it, ends first)."""
        from fused_render import browser_watch as bw

        url = self._url_of(entry.view) or ""
        if not url or bw.is_signin(url):
            return  # a sign-in page is one step, made when the tab got there
        site = bw.site_of(url)
        title = str(entry.view.title() or "")
        if entry.visit is None or entry.visit["site"] != site:
            self._visit_page(entry, url, title)
        held = entry.visit
        if held is None or held["site"] != site:
            return
        step = dict(item)
        step["page"] = {"url": bw.scrub_url(url), "title": bw.page_title(url, title)}
        held["acted"] = True
        self._visit_add(entry, step)

    def _visit_add(self, entry: _Entry, step: dict) -> None:
        from fused_render import browser_watch as bw

        held = entry.visit
        if held is None:
            return
        last = held["steps"][-1] if held["steps"] else None
        if (last is not None and step.get("how") == "type"
                and all(last.get(k) == step.get(k) for k in ("how", "role", "text", "private"))
                and (last.get("page") or {}).get("url") == (step.get("page") or {}).get("url")):
            held["last_at"] = time.monotonic()
            return  # one "typed in" per run of keys in one field
        held["last_at"] = time.monotonic()
        step["t"] = int(held["last_at"] - held["start"])
        held["steps"].append(step)
        if len(held["steps"]) >= bw.VISIT_MAX_STEPS:
            self._end_visit(entry)

    def _end_visit(self, entry: _Entry) -> None:
        """The visit is over: filed for the Browser expert when learning is
        still on (read now) and it holds enough of the person's own steps
        (`browser_watch.save_visit`), else dropped."""
        from fused_render import browser_watch as bw

        held, entry.visit = entry.visit, None
        if held is None or not learning_on(fresh=True):
            return
        try:
            bw.save_visit(held["site"], held["steps"], held["first_title"])
        except Exception:  # noqa: BLE001 — learning is best-effort; browsing goes on
            logger.debug("browser view %s: a visit was not filed", entry.id, exc_info=True)

    def _arm_sweep(self) -> None:
        """While any visit is open, look every minute for idle ones."""
        if getattr(self, "_sweeping", False):
            return
        self._sweeping = True
        from PyObjCTools import AppHelper

        AppHelper.callLater(60.0, self._sweep)

    def _sweep(self) -> None:
        from fused_render import browser_watch as bw

        self._sweeping = False
        now = time.monotonic()
        live = False
        for entry in list(self._views.values()):
            if entry.visit is None:
                continue
            if not learning_on() or now - entry.visit["last_at"] >= bw.VISIT_IDLE_S:
                if learning_on():
                    self._end_visit(entry)
                else:
                    entry.visit = None
            else:
                live = True
        if live:
            self._arm_sweep()

    def recent_actions(self, vid: str) -> list:
        """The person's last clicks and Enters on ``vid`` (`recent`, for the
        quick actions), oldest first; none for a closed tab. Main thread."""
        entry = self._views.get(vid)
        return list(entry.recent) if entry is not None else []

    def tab_list(self) -> list:
        """This window's browser tabs (a popup waiting for its tab left out),
        oldest first: ``{vid, url, title, profile, chat, shown}``; ``profile``
        is the tab's profile id (None: the default one). Main thread."""
        shown = self.shown_id()
        return [{"vid": vid, "url": self._url_of(e.view) or e.asked or "",
                 "title": str(e.view.title() or ""), "profile": e.profile,
                 "chat": e.chat, "shown": vid == shown}
                for vid, e in self._views.items() if e.deadline is None]

    def show_view(self, vid: str) -> bool:
        """Ask the host to show the tab of view ``vid`` (the chat's
        `browser_show`, D1745); False when there is no such view. Main thread."""
        return self.enabled and self.has_view(vid) and self._emit({"type": "show", "id": vid})

    def take_person_log(self, vid: str) -> list:
        """The reader's actions in ``vid`` since the last call, oldest first,
        and the log cleared; the view is watched from now on. Main thread."""
        entry = self._views.get(vid)
        if entry is None:
            return []
        entry.watched = True
        log, entry.person_log = list(entry.person_log), []
        entry.logged_url = self._url_of(entry.view) or entry.logged_url
        return log

    def catch_dialogs(self, vid: str, accept: bool) -> None:
        """The chat's browser tools hold ``vid``'s page dialogs until
        `release_dialogs`; a tool click or key counts as a press in it (the
        page may open the tab it asks for). Main thread."""
        entry = self._views.get(vid)
        if entry is not None:
            entry.drive_dialogs = {"accept": bool(accept), "seen": []}
            entry.failed = None

    def tool_pressed(self, vid: str) -> None:
        """A tool click or key is about to press in ``vid``. Main thread."""
        entry = self._views.get(vid)
        if entry is not None:
            entry.tool_press = time.monotonic()

    def release_dialogs(self, vid: str) -> dict:
        """``{dialogs, failed}`` since `catch_dialogs`; the page's dialogs are
        the reader's again. Main thread."""
        entry = self._views.get(vid)
        if entry is None:
            return {"dialogs": [], "failed": None}
        held, entry.drive_dialogs = entry.drive_dialogs, None
        return {"dialogs": (held or {}).get("seen", []), "failed": entry.failed}

    def view_ids(self) -> list:
        """This window's views, oldest first. Main thread."""
        return [vid for vid, e in self._views.items() if e.deadline is None]

    def dialog_allowed(self, vid: str) -> bool:
        entry = self._views.get(vid)
        return entry is not None and not entry.muted

    def dialog_shown(self, vid: str) -> bool:
        """Count a dialog of ``vid``'s page; True from its second on: the
        panel then offers to stop them."""
        entry = self._views.get(vid)
        if entry is None:
            return False
        entry.dialogs += 1
        return entry.dialogs >= 2

    def mute_dialogs(self, vid: str) -> None:
        entry = self._views.get(vid)
        if entry is not None:
            entry.muted = True
            logger.info("browser view %s: dialogs stopped for this page", vid)

    def ask_external(self, url: str | None) -> None:
        """A link to another app's scheme, clicked in a web page: ask, then
        hand it to LaunchServices. Called on a turn of its own (the delegate
        defers it), never inside the engine's callback."""
        scheme = bp.scheme_of(url)
        if not url or not scheme:
            return
        alert = NSAlert.alloc().init()
        alert.setMessageText_(f"Open this “{scheme}” link in another app?")
        alert.setInformativeText_(url[:300])
        alert.addButtonWithTitle_("Open")
        alert.addButtonWithTitle_("Cancel")
        if alert.runModal() == NSAlertFirstButtonReturn:
            from fused_render.mac_window import _open_external

            _open_external(url)

    def _said(self, profile: str | None, origin: str, kind: str) -> bool | None:
        """The reader's answer for ``kind`` on ``origin`` in ``profile``: a
        remembered yes (`browser_site_permissions`, every window, every
        launch), a no given in this window, or None (not asked yet)."""
        if (profile, origin, kind) in self._permissions:
            return self._permissions[(profile, origin, kind)]
        try:
            from fused_render.shell import browser_site_permissions

            kept = browser_site_permissions.state(profile, origin, kind)
            if kept != "ask":
                return kept == "allow"
        except Exception:  # noqa: BLE001 — unreadable: ask again
            logger.warning("browser: site permissions unreadable", exc_info=True)
        return None

    def _record(self, profile: str | None, origin: str, kinds, answer: bool) -> None:
        # A screen share is never remembered, either way (D1785): an older
        # engine still asks it here.
        kinds = [k for k in kinds if k != "screen"]
        if not kinds:
            return
        for kind in kinds:
            self._permissions[(profile, origin, kind)] = answer
        # Either answer is kept (D1788): the bar's site permissions control
        # takes a no back as easily as a yes.
        try:
            from fused_render.shell import browser_site_permissions

            browser_site_permissions.set_state(profile, origin, kinds, "allow" if answer else "block")
        except Exception:  # noqa: BLE001 — still answered for this window
            logger.warning("browser: could not remember site permissions", exc_info=True)

    def request_permissions(self, kinds, origin: str | None, vid: str | None, done) -> None:
        """A web page's permission request (from web view ``vid``) — one
        request's kinds together, e.g. camera AND microphone — answered by
        ``done(allowed)`` once the reader and macOS have (D1750). The engine
        holds the page's request meanwhile, so the page's first try works:
        no "try again". Asked once per site (origin) and browser profile
        (D1741); either answer is remembered across windows and launches
        (a no as Blocked, D1788; the bar's control changes it). A kind macOS gates (camera, microphone) is then asked
        of macOS once (`browser_media_access`); one macOS refused is
        explained, with the way to System Settings."""
        ks = bp.permission_kinds(kinds)
        question = bp.permission_question(ks, origin)
        if question is None:
            logger.info("%s permission request from %s -> deny", "+".join(ks), bp.host_of(origin) or "?")
            done(False)
            return
        profile, okey = self._profile_of(vid), bp.origin_key(origin)
        said = [self._said(profile, okey, k) for k in ks]
        if any(a is False for a in said):
            done(False)
            return
        if all(a is True for a in said):
            self._hint_remembered(vid, profile, okey, origin, ks)
            self._system_gate(ks, done)
            return
        key = (profile, okey, tuple(sorted(ks)))
        waiting = self._asking.get(key)
        if waiting is not None:
            waiting.append(done)
            return
        self._asking[key] = [done]
        from PyObjCTools import AppHelper

        AppHelper.callAfter(self._ask_permission, key, question, ks)

    def allow_permission(self, kind: str, origin: str | None, vid: str | None = None) -> bool:
        """An engine without the asynchronous call (`request_permissions`)
        wants its answer now: what the reader already said, else refused
        while the question is asked (that engine's page must try again)."""
        result: list[bool] = []
        ks = [kind]
        if bp.permission_question(ks, origin) is None:
            return False
        said = self._said(self._profile_of(vid), bp.origin_key(origin), kind)
        if said is not None:
            return said
        self.request_permissions(ks, origin, vid, result.append)
        return bool(result and result[0])

    def _present(self, alert, answer) -> None:
        """``alert`` as a sheet on this window — the app keeps running while
        it is up — or modal when the window is gone; ``answer(response)``."""
        ns = self.window.ns if self.window is not None else None
        if ns is not None and ns.isVisible():
            alert.beginSheetModalForWindow_completionHandler_(ns, lambda r: answer(int(r)))
        else:
            answer(int(alert.runModal()))

    def _ask_permission(self, key: tuple, question: str, kinds: list[str]) -> None:
        profile, origin, _ = key
        alert = NSAlert.alloc().init()
        alert.setMessageText_(question)
        if any(k in bp.SYSTEM_GATED_KINDS for k in kinds):
            alert.setInformativeText_("macOS may ask you too, once.")
        alert.addButtonWithTitle_("Allow")
        alert.addButtonWithTitle_("Don’t Allow")

        def answered(response: int) -> None:
            answer = response == NSAlertFirstButtonReturn
            # Only the two buttons are answers (D1788): a sheet that went
            # without one (its window closed, the run aborted) refuses this
            # request and keeps nothing, so the next one asks again.
            if answer or response == NSAlertFirstButtonReturn + 1:
                self._record(profile, origin, kinds, answer)
            logger.info("%s permission for %s -> %s", "+".join(kinds), origin,
                        "grant" if answer else "deny" if response == NSAlertFirstButtonReturn + 1 else "no answer")
            for done in self._asking.pop(key, []):
                if answer:
                    self._system_gate(kinds, done)
                else:
                    done(False)
        try:
            self._present(alert, answered)
        except Exception:  # noqa: BLE001 — never strands the page's request
            logger.exception("browser permission panel failed")
            for done in self._asking.pop(key, []):
                done(False)

    def _system_gate(self, kinds, done) -> None:
        """macOS's own yes for the kinds it gates, then ``done``."""
        if not any(k in bp.SYSTEM_GATED_KINDS for k in kinds):
            done(True)
            return
        from fused_render import browser_media_access as bma

        def gated(ok: bool, refused: str | None) -> None:
            done(ok)
            if not ok and refused is not None:
                self._explain_refused(refused)
        bma.ensure(kinds, gated)

    def _explain_refused(self, kind: str) -> None:
        """macOS refuses ``kind`` to the app: say where to turn it on, once
        per window and kind (a page retrying is not a stream of panels)."""
        from fused_render import browser_media_access as bma

        if kind in self._explained:
            return
        self._explained.add(kind)
        name = bma.SETTINGS_NAMES.get(kind, kind)
        alert = NSAlert.alloc().init()
        alert.setMessageText_(f"Fused Render can’t use your {name.lower()}")
        alert.setInformativeText_(
            f"Turn on Fused Render in System Settings → Privacy & Security → {name}, "
            "then reload the page.")
        alert.addButtonWithTitle_("Open System Settings")
        alert.addButtonWithTitle_("Not Now")

        def answered(response: int) -> None:
            if response == NSAlertFirstButtonReturn:
                from fused_render.mac_window import _open_external

                _open_external(bma.SETTINGS_URLS[kind])
        self._present(alert, answered)

    # ---- in use, and the bar's site permissions (D1788 / SPEC BT-31) -------------------

    def _hint_remembered(self, vid, profile, okey: str, origin, kinds) -> None:
        """A request answered from a remembered Allow, unasked: the bar says
        so once per site and profile per run, without a sheet (D1788)."""
        key = (profile, okey)
        if vid is None or key in _HINTED:
            return
        shown = [k for k in kinds if k in bp.SITE_PERMISSION_KINDS]
        if not shown:
            return
        _HINTED.add(key)
        self._emit(bp.perm_hint_event(vid, bp.host_of(origin), shown))

    def media_access(self, vid: str, video: bool, audio: bool) -> None:
        """The engine says what view ``vid``'s page may capture now: the tab
        and its bar show camera / microphone marks meanwhile (D1788)."""
        if vid not in self._views:
            return
        cap = self._capture.setdefault(vid, {})
        cap["video"], cap["audio"] = bool(video), bool(audio)
        if not video:
            cap["camera"] = False   # every video capture ended: no camera either
        self._tell_capture(vid)

    def camera_tracks(self, vid: str, live: bool) -> None:
        """A page of view ``vid`` holds a live camera track (``live``), or its
        last one ended (D1788)."""
        if vid not in self._views:
            return
        self._capture.setdefault(vid, {})["camera"] = bool(live)
        self._tell_capture(vid)

    def _in_use(self, vid: str) -> dict:
        cap = self._capture.get(vid) or {}
        video = cap.get("video") is True
        sharing = cap.get("sharing") is True or time.monotonic() < cap.get("picked_until", 0.0)
        # Video access is the camera or a screen share: while one shares (or
        # is about to), only a live camera track of the page counts.
        camera = video and (cap.get("camera") is True if sharing else True)
        return {"camera": camera, "microphone": cap.get("audio") is True}

    def _tell_capture_later(self, vid: str) -> None:
        if vid in self._views:
            self._tell_capture(vid)

    def _tell_capture(self, vid: str) -> None:
        cap = self._capture.setdefault(vid, {})
        now = self._in_use(vid)
        told = (now["camera"], now["microphone"])
        if cap.get("told", (False, False)) == told:
            return
        cap["told"] = told
        logger.info("browser view %s: camera %s, microphone %s", vid,
                    "on" if told[0] else "off", "on" if told[1] else "off")
        self._emit(bp.capture_event(vid, *told))

    def _site_of(self, vid: str) -> tuple[str | None, str, str]:
        """(profile, origin key, host) of the page view ``vid`` shows."""
        state = self.view_state(vid) or {}
        url = state.get("url") or ""
        return self._profile_of(vid), bp.origin_key(url), bp.host_of(url)

    def _perm(self, msg: dict) -> None:
        """The bar's site permissions control (D1788 / SPEC BT-31): the tab's
        site's answers, a change to one kind, or all forgotten — kept for
        every window and launch, and in force for the next request at once.
        A kind blocked while the page uses it asks for a reload: the engine
        cannot take back a device a page already holds."""
        vid = msg["id"]
        if vid not in self._views:
            return
        profile, okey, host = self._site_of(vid)
        if not okey:
            # No web page (a file, about:blank): nothing to keep, an empty
            # answer so the popover never waits.
            self._emit(bp.site_perms_event(vid, "", {}, self._in_use(vid)))
            return
        from fused_render.shell import browser_site_permissions as sp

        reload = False
        try:
            if msg["do"] == "set":
                sp.set_state(profile, okey, [msg["kind"]], msg["state"])
                changed = [msg["kind"]]
                reload = msg["state"] == "block" and self._in_use(vid).get(msg["kind"], False)
            elif msg["do"] == "reset":
                changed = list(bp.SITE_PERMISSION_KINDS)
                reload = any(self._in_use(vid).values())
                sp.reset_site(profile, okey)
            else:
                changed = []
            perms = sp.site(profile, okey)
        except Exception:  # noqa: BLE001 — unreadable: nothing kept
            logger.warning("browser: site permissions unreadable", exc_info=True)
            perms, changed = {}, []
        # What this run already said for the site goes too, in every window:
        # the next request reads the kept answer.
        for owner in list(_owners):
            for k in changed:
                owner._permissions.pop((profile, okey, k), None)
        if changed:
            _HINTED.discard((profile, okey))
            logger.info("browser view %s: site permissions of %s %s", vid, host,
                        msg["do"] if msg["do"] == "reset" else f"{msg['kind']} -> {msg['state']}")
        self._emit(bp.site_perms_event(vid, host, perms, self._in_use(vid), reload))

    # ---- screen sharing (D1785 / SPEC BT-30) --------------------------------------------

    def pick_screen(self, origin: str | None, vid: str | None, done) -> None:
        """A web page's getDisplayMedia from view ``vid``: ask the reader —
        every time, never remembered — and let them choose a screen or a
        window; ``done(source)`` with the chosen source
        (`browser_screen_share`), or ``done(None, error name)``. Only the
        tab on screen may ask (the sheet names the site the reader sees),
        one question at a time. macOS's own gate (Screen Recording) is read
        first: granted → one sheet with the choice; not → Allow / Don't
        Allow, and only after Allow is macOS asked."""
        question = bp.permission_question(["screen"], origin)
        entry = self._views.get(vid) if vid else None
        if question is None or entry is None or self._front != vid or self._screen_asking:
            logger.info("screen share request from %s -> deny (%s)", bp.host_of(origin) or "?",
                        "no site" if question is None else "not the shown tab" if self._front != vid
                        else "a question is up" if self._screen_asking else "no view")
            done(None, "NotAllowedError")
            return
        self._screen_asking = True

        def finish(source: str | None, error: str | None = None) -> None:
            self._screen_asking = False
            logger.info("screen share for %s -> %s", bp.host_of(origin), source or error or "deny")
            if source and vid is not None:
                # The engine's video access may come before the page's share
                # says it is on: no camera mark meanwhile (D1788).
                self._capture.setdefault(vid, {})["picked_until"] = time.monotonic() + 15.0
                # The grace ends on its own: the marks are worked out again
                # then, whatever else happened meanwhile.
                from PyObjCTools import AppHelper as _AH

                _AH.callLater(15.1, self._tell_capture_later, vid)
            done(source, error)
        from PyObjCTools import AppHelper

        AppHelper.callAfter(self._ask_screen, question, finish)

    def _ask_screen(self, question: str, finish, macos_said_yes: bool = False) -> None:
        from fused_render import browser_screen_share as bss

        try:
            if not macos_said_yes and not bss.granted():
                self._ask_screen_first(question, finish)
                return
            rows = bss.sources()
            if not rows:
                finish(None, "NotFoundError")
                return
            alert = NSAlert.alloc().init()
            alert.setMessageText_(question)
            alert.setInformativeText_("Choose what to share. You are asked each time.")
            popup = bss.menu(rows)
            alert.setAccessoryView_(popup)
            alert.addButtonWithTitle_("Share")
            alert.addButtonWithTitle_("Don’t Allow")

            def answered(response: int) -> None:
                finish(bss.chosen(popup, rows) if response == NSAlertFirstButtonReturn else None)
            self._present(alert, answered)
        except Exception:  # noqa: BLE001 — never strands the page's request
            logger.exception("browser screen share panel failed")
            finish(None)

    def _ask_screen_first(self, question: str, finish) -> None:
        """macOS has not let the app record the screen: the reader's yes
        first, then macOS's own question (its dialog the first time; after
        that, the app says where to turn it on)."""
        from fused_render import browser_screen_share as bss

        alert = NSAlert.alloc().init()
        alert.setMessageText_(question)
        alert.setInformativeText_("macOS will ask you too.")
        alert.addButtonWithTitle_("Allow")
        alert.addButtonWithTitle_("Don’t Allow")

        def answered(response: int) -> None:
            if response != NSAlertFirstButtonReturn:
                finish(None)
                return
            asked = bss.asked_before()
            bss.mark_asked()
            try:
                ok = bss.request()
            except Exception:  # noqa: BLE001
                logger.warning("browser: could not ask macOS for Screen Recording", exc_info=True)
                ok = False
            if ok:
                # Granted already (in System Settings meanwhile): the choice.
                self._ask_screen(question, finish, macos_said_yes=True)
                return
            finish(None, "NotAllowedError")
            if asked:
                self._explain_screen()
        self._present(alert, answered)

    def _explain_screen(self) -> None:
        """macOS does not let the app record the screen: where to turn it on.
        Every refused share says it (each one is the reader's own click)."""
        from fused_render import browser_screen_share as bss

        alert = NSAlert.alloc().init()
        alert.setMessageText_("Fused Render can’t share your screen")
        alert.setInformativeText_(
            "Turn on Fused Render in System Settings → Privacy & Security → "
            "Screen & System Audio Recording, then quit and reopen Fused Render.")
        alert.addButtonWithTitle_("Open System Settings")
        alert.addButtonWithTitle_("Not Now")

        def answered(response: int) -> None:
            if response == NSAlertFirstButtonReturn:
                from fused_render.mac_window import _open_external

                _open_external(bss.SETTINGS_URL)
        self._present(alert, answered)

    def screen_sharing(self, vid: str, on: bool) -> None:
        """A page of view ``vid`` shares the screen (``on``) or stopped:
        the tab wears the sharing mark meanwhile (D1785)."""
        if vid not in self._views:
            return
        logger.info("browser view %s: screen sharing %s", vid, "on" if on else "off")
        cap = self._capture.setdefault(vid, {})
        cap["sharing"] = bool(on)
        cap.pop("picked_until", None)
        self._emit(bp.share_event(vid, on))
        self._tell_capture(vid)

    # ---- keys --------------------------------------------------------------------------

    def _holds_keyboard(self, only: "_Entry | None" = None) -> bool:
        """Does a web view of this window (``only``: that one) have the
        keyboard?"""
        window = self.window
        ns = window.ns if window is not None else None
        if ns is None:
            return False
        boxes = {id(only.clip)} if only is not None else {id(e.clip) for e in self._views.values()}
        view = ns.firstResponder()
        for _ in range(64):
            if view is None or not hasattr(view, "superview"):
                return False
            if isinstance(view, _BrowserClip):
                return id(view) in boxes
            view = view.superview()
        return False

    def takes_key(self, event) -> bool:
        """A key-down the process is about to dispatch: True when this
        window's host owns that combo and a web view has the keyboard — the
        press is then the host's (`key` event), not the web page's."""
        window = self.window
        ns = window.ns if window is not None else None
        if ns is None or not self.enabled or not self._keys:
            return False
        target = event.window()
        if target is None or target.windowNumber() != ns.windowNumber():
            return False
        combo = bp.combo_of(event.charactersIgnoringModifiers(), event.modifierFlags())
        if combo is None or combo not in self._keys or not self._holds_keyboard():
            return False
        if event.isARepeat():
            return True  # held down: its first press was the one
        self._key_seq += 1
        n = self._key_seq
        self._pending_keys[n] = event
        self._emit({"type": "key", "n": n, "combo": combo})
        from PyObjCTools import AppHelper

        AppHelper.callLater(KEY_ANSWER_S, self._pending_keys.pop, n, None)
        return True

    def _key_answer(self, n: int, handled: bool) -> None:
        """The host's answer to a forwarded key: it used it (nothing more to
        do), or it did not — then the menu's own item for it runs, as it
        would have had the web page let the press through (⌘W with one tab
        left: Close Window). A host that never answers (busy for seconds)
        gets no default: the press is let go — a late ⌘W must not close
        the window while the host also closes the tab."""
        event = self._pending_keys.pop(n, None)
        if event is None or handled:
            return
        menu = NSApp.mainMenu()
        if menu is not None:
            menu.performKeyEquivalent_(event)

    # ---- for the window's own chrome -----------------------------------------------------

    def active(self):
        """The web view on screen (the shown tab's), or None: what the
        window's Reload / Back / Forward / Print / Copy URL act on."""
        for entry in self._views.values():
            if entry.deadline is None and entry.on_screen():
                return entry.view
        return None

    def active_url(self) -> str | None:
        """The address asked of the view on screen, or None: where it is
        going while it has not said where it is (a view starts
        asynchronously, and reports its address a moment later)."""
        for entry in self._views.values():
            if entry.deadline is None and entry.on_screen():
                return entry.asked
        return None

    # ---- for the chat's browser tools (`browser_drive`, D1745) ---------------------------

    def shown_id(self) -> str | None:
        """The id of the view of the browser tab on screen, or None: the one
        whose box shows, else the shown tab's while something stands in for
        it (a comment round's picture, the address field's list). Main thread."""
        for entry in self._views.values():
            if entry.deadline is None and entry.on_screen():
                return entry.id
        front = self._views.get(self._front) if self._front else None
        return front.id if front is not None and front.deadline is None else None

    def tell_drive(self, vid: str, on: bool, chat: str | None = None) -> None:
        """Tell the host whether chat ``chat`` drives view ``vid`` (D1745). Main thread."""
        if self.enabled and vid in self._views:
            self._emit(bp.drive_event(vid, on, chat))

    def open_shown(self, url: str) -> bool:
        """Ask the host for a new browser tab on ``url`` for the chat (never a
        tab of the person's already on it). Main thread."""
        return self.enabled and bp.is_web_url(url) and self._emit(bp.open_event(url, None, None, fresh=True))


    def has_view(self, vid: str) -> bool:
        """Is view ``vid`` still one of this window's? Main thread."""
        entry = self._views.get(vid)
        return entry is not None and entry.deadline is None

    def view_state(self, vid: str) -> dict | None:
        """``{url, loading, back, shown}`` of view ``vid`` (``shown``: its box is
        on screen), None when it is gone. Main thread."""
        entry = self._views.get(vid)
        if entry is None:
            return None
        view = entry.view
        return {"url": self._url_of(view) or entry.asked,
                "loading": bool(view.isLoading()), "back": bool(view.canGoBack()),
                "shown": entry.on_screen(), "chat": entry.chat}

    def load(self, vid: str, url: str) -> bool:
        """Load ``url`` (already checked by the caller) in view ``vid``; False
        when it is gone. Main thread."""
        entry = self._views.get(vid)
        if entry is None:
            return False
        self._load(entry, url)
        return True

    def go_back(self, vid: str) -> bool:
        """One step back in view ``vid``; False when it has none. Main thread."""
        entry = self._views.get(vid)
        if entry is None or not entry.view.canGoBack():
            return False
        entry.view.goBack()
        return True

    def go_forward(self, vid: str) -> bool:
        """One step forward in view ``vid``; False when it has none. Main thread."""
        entry = self._views.get(vid)
        if entry is None or not entry.view.canGoForward():
            return False
        entry.view.goForward()
        return True

    def devtools_batch(self, vid: str, calls: list, timeout: float = 10.0) -> list:
        """Send every ``(method, params)`` of ``calls`` to view ``vid``'s
        DevTools in one main-thread turn; one item per call, the result dict
        or a RuntimeError. Server thread only (it waits for the main thread);
        raises RuntimeError when the view is gone or the engine has no
        DevTools, TimeoutError when the answers do not all come in time."""
        if threading.current_thread() is threading.main_thread():
            raise RuntimeError("devtools_batch waits for the main thread: never call it there")
        calls = list(calls)
        out: list = [None] * len(calls)
        left = [len(calls)]
        done = threading.Event()
        failed: list = []
        if not calls:
            return out

        def answer(i, value):
            out[i] = value
            left[0] -= 1
            if left[0] <= 0:
                done.set()

        def start():
            from fused_render.canvas_layout_shot_mac import DEVTOOLS_SEL, _register_metadata

            entry = self._views.get(vid)
            view = entry.view if entry is not None else None
            if view is None or not view.respondsToSelector_(DEVTOOLS_SEL):
                failed.append("the browser tab is gone" if view is None
                              else "this engine cannot be driven (no DevTools)")
                done.set()
                return
            _register_metadata()
            for i, (method, params) in enumerate(calls):
                def answered(result_json, error, i=i, method=method):
                    # Inside the engine's callback: never raise here.
                    try:
                        if error is not None:
                            answer(i, RuntimeError("%s: %s" % (method, _devtools_error(error))))
                        else:
                            answer(i, json.loads(result_json or "{}"))
                    except Exception as exc:  # noqa: BLE001
                        answer(i, RuntimeError("%s: %s" % (method, exc)))
                try:
                    view.callDevToolsMethod_paramsJSON_completionHandler_(
                        method, json.dumps(params or {}), answered)
                except Exception as exc:  # noqa: BLE001 — the page stays live
                    answer(i, RuntimeError("%s: %s" % (method, exc)))

        from PyObjCTools import AppHelper

        AppHelper.callAfter(start)
        if not done.wait(timeout):
            raise TimeoutError("the browser tab did not answer in %.0f s" % timeout)
        if failed:
            raise RuntimeError(failed[0])
        return out

    def devtools(self, vid: str, method: str, params: dict | None = None,
                 timeout: float = 10.0) -> dict:
        """One DevTools call on view ``vid``: its result, or RuntimeError /
        TimeoutError (`devtools_batch`). Server thread only."""
        res = self.devtools_batch(vid, [(method, params or {})], timeout)[0]
        if isinstance(res, Exception):
            raise res
        return res

    # ---- closing ------------------------------------------------------------------------

    def _close(self, vid: str) -> None:
        if vid in self._views:
            # Its Listen switch goes off with it, for good (D1781).
            from fused_render import browser_listen

            browser_listen.view_closed(self, vid)
            browser_listen.forget_view(self, vid)
        entry = self._views.get(vid)
        if entry is not None and entry.visit is not None:
            self._end_visit(entry)  # closed mid-visit (a tab, the window, the app quitting)
        entry = self._views.pop(vid, None)
        self._capture.pop(vid, None)
        if entry is None:
            return
        view, delegate = entry.view, entry.delegate
        for key in _KVO_KEYS:
            try:
                view.removeObserver_forKeyPath_(delegate, key)
            except Exception:  # noqa: BLE001 — already removed
                pass
        delegate._owner = None
        had_keyboard = self._holds_keyboard(entry)
        # OUT OF THE WINDOW FIRST. CEF's standard close of a browser sends
        # `performClose:` to the window its view is in — right for a window's
        # own view, and it would close the whole window under a tab's. A view
        # in no window closes its browser alone (the same order the window's
        # own teardown ends up in: detached, then destroyed).
        try:
            view.setDelegate_(None)
            entry.clip.removeFromSuperview()
        except Exception:  # noqa: BLE001 — still close its browser below
            logger.debug("detaching browser view failed", exc_info=True)
        try:
            view.stopLoading()
            # Closed explicitly (its renderer goes with it); dropping the
            # view alone would leave the page running.
            view.closeBrowser()
        except Exception:  # noqa: BLE001
            logger.debug("closing browser view failed", exc_info=True)
        if had_keyboard:
            # The keyboard went with it: the shell's own page takes it, not
            # nobody.
            self._focus(None)
        logger.info("browser view %s closed", vid)

    def close_all(self) -> None:
        for vid in list(self._views):
            self._close(vid)
        self._pending_keys.clear()
        self._first_loads.clear()
