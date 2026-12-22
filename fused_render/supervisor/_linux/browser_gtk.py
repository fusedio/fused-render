"""Browser tabs on Linux (SPEC §58): the GTK3 + WebKitGTK half.

`browser_tabs.BrowserTabs` decides; `GtkBrowserBackend` enacts for one window.
Layout of a window that has browser tabs::

    Gtk.Window
      Gtk.Overlay
        main child   the shell WebView (the app's own page)
        overlay      one WebView per browser tab, over the shell's slot

The shell stays the window's main child so its layout, its keys and its
pointer are exactly what they are without browser tabs. A tab's view is an
overlay child placed over the slot by `get-child-position` (`place`), hidden and kept
alive while its tab is not the shown one, and closed when its tab is.

THE APP'S UI STAYS ON TOP (BT-6). The shell's menus, tooltips and cards are
drawn by the shell view, which is UNDER the web page's view, so the view is
cut out where they are:

* painting — the view's ``draw`` handlers clip every paint to the view's box
  minus its holes (even-odd, the holes' corner radius kept), so the shell
  shows through there; the modal scrim (`dim`) is painted over the same
  clipped box, so it is cut like the page;
* pointer — the view's GdkWindows get an input shape of the same box minus the
  holes' rectangles, so a press in a hole is the shell's (GDK picks the
  window under the pointer by those shapes); a ``block`` view (a modal's scrim
  over it, or more holes than the cap) takes no pointer at all.

Why not the GdkWindow's own shape: on Wayland these are client-side windows
and `shape_combine_region` changes nothing that is painted. If the clip cannot
be had (no pycairo, an unrealized window) the view is kept off screen while
the shell has anything over it: the app's UI is never under a web page, at the
price of the page vanishing behind a menu.
"""
from __future__ import annotations

import io
import json
import os

from fused_render import browser_policy as bp
from fused_render import window_policy
from fused_render.supervisor._linux.browser_tabs import BrowserTabs, gdk_combo

#: Chrome's zoom levels: a step goes to the next one.
_ZOOM_LEVELS = (0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75,
                2.0, 2.5, 3.0, 4.0, 5.0)

def nonce_script(nonce: str) -> str:
    """The shell document's own channel to the host. WebKitGTK exposes a
    registered message handler to every frame of the view, as a fresh object
    on each access; this makes the ``postMessage`` of the top frame's handler
    class carry ``nonce`` (known to this window's top document alone: the
    script runs in the top frame only, each frame has its own class, and the
    nonce lives in a closure) so the host drops what a cross-origin subframe
    posts on it (BT-10, D1762)."""
    return (
        "(function(n){try{var h=window.webkit.messageHandlers.%(name)s;"
        "var proto=Object.getPrototypeOf(h);var post=proto.postMessage;"
        "Object.defineProperty(proto,'postMessage',{value:function(m){"
        "return post.call(this,n+String(m));},configurable:false,writable:false});"
        "}catch(e){}})(%(nonce)s);" % {"name": bp.HANDLER_NAME, "nonce": _js_string(nonce)})


def _js_string(value: str) -> str:
    return json.dumps(value)


def message_text(result) -> str:
    """The string a script-message-received signal carries (a JavascriptResult
    on WebKitGTK 4.0/4.1 bindings, a JSC value on newer ones)."""
    getter = getattr(result, "get_js_value", None)
    value = getter() if getter is not None else result
    return value.to_string()


def strip_nonce(body, nonce: str):
    """``body`` without the window's nonce, or None when it lacks it."""
    if isinstance(body, str) and body.startswith(nonce):
        return body[len(nonce):]
    return None


class BrowserContexts:
    """The WebKit contexts of browser tabs, one per browser profile, each in
    a data directory of its own: a sign-in is kept across restarts, in that
    profile only (BT-15). The default profile's is separate from the app's own
    pages' store."""

    def __init__(self, tk, state_dir, log, on_download) -> None:
        self.tk, self._dir, self._log, self._on_download = tk, state_dir, log, on_download
        self._contexts: dict = {}

    def context_for(self, profile: str | None):
        key = profile if bp.is_profile_id(profile) else None
        context = self._contexts.get(key)
        if context is not None:
            return context
        wk = self.tk.WebKit2
        base = os.path.join(str(self._dir), "browser-profiles", key or "default")
        os.makedirs(base, exist_ok=True)
        manager = wk.WebsiteDataManager(base_data_directory=base,
                                        base_cache_directory=base + "/cache")
        try:
            manager.get_cookie_manager().set_persistent_storage(
                base + "/cookies.sqlite", wk.CookiePersistentStorage.SQLITE)
        except Exception as error:  # noqa: BLE001 - tabs still work, sign-ins just do not stay
            self._log(f"browser profile cookies not persistent: {error!r}")
        context = wk.WebContext.new_with_website_data_manager(manager)
        context.connect("download-started", self._on_download)
        self._contexts[key] = context
        return context


class _BView:
    """One browser tab's web view and how it is drawn."""

    def __init__(self, vid: str, view, profile) -> None:
        self.id, self.view, self.profile = vid, view, profile
        self.frame = None
        self.holes: list = []
        self.block = False
        self.dim = None
        self.visible = False
        self.clipped = True
        self.shaped = False  # an input shape is set on its windows


class GtkBrowserBackend:
    """What `BrowserTabs` asks of the toolkit, for one window."""

    profiles = True

    def __init__(self, tk, win, overlay, contexts: BrowserContexts, open_external, log) -> None:
        self.tk, self._win, self._overlay = tk, win, overlay
        self._contexts, self.open_external, self._log = contexts, open_external, log
        self.tabs: BrowserTabs | None = None
        self._views: dict = {}  # WebView -> _BView
        # A Gtk.Overlay gives a child its natural size, and a size request is
        # only a floor under that: the overlay is asked where each view goes.
        overlay.connect("get-child-position", self._child_position)
        try:
            import cairo  # noqa: PLC0415

            self._cairo = cairo
        except ImportError:
            self._cairo = None
            log("pycairo is missing: browser tabs hide behind the app's own menus")

    # ---- the toolkit's side of `BrowserTabs` ----------------------------------------

    def emit(self, script: str) -> None:
        view = self._win.view
        if hasattr(view, "evaluate_javascript"):
            view.evaluate_javascript(script, -1, None, None, None, None, None)
        else:  # WebKitGTK before 2.40
            view.run_javascript(script, None, None, None)

    def metrics(self):
        view = self._win.view
        alloc = view.get_allocation()
        return float(alloc.width), float(alloc.height), float(view.get_scale_factor() or 1)

    def after(self, delay_s: float, fn) -> None:
        GLib = self.tk.GLib

        def run():
            try:
                fn()
            except Exception as error:  # noqa: BLE001 - no caller to re-raise to
                self._log(f"browser tab timer failed: {error!r}")
            return False

        if delay_s <= 0:
            GLib.idle_add(run)
        else:
            GLib.timeout_add(int(delay_s * 1000), run)

    def make_view(self, vid: str, profile, related):
        wk, Gtk = self.tk.WebKit2, self.tk.Gtk
        ucm = wk.UserContentManager()
        ucm.register_script_message_handler(bp.HANDLER_NAME)
        ucm.connect("script-message-received::" + bp.HANDLER_NAME,
                    lambda _m, result, vid=vid: self._on_page_message(vid, result))
        if related is not None:
            view = wk.WebView(related_view=related.view, user_content_manager=ucm)
        else:
            view = wk.WebView(web_context=self._contexts.context_for(profile),
                              user_content_manager=ucm)
        settings = view.get_settings()
        settings.set_enable_developer_extras(True)
        bview = _BView(vid, view, profile)
        self._views[view] = bview
        view.set_halign(Gtk.Align.START)
        view.set_valign(Gtk.Align.START)
        view.set_no_show_all(True)
        self._overlay.add_overlay(view)
        view.hide()
        self._overlay.set_overlay_pass_through(view, False)
        view.connect("draw", lambda w, cr: self._draw(bview, cr))
        view.connect("size-allocate", lambda w, _a: self._reshape(bview))
        view.connect("realize", lambda w: self._reshape(bview))
        view.connect("notify::uri", lambda *_a: self._changed(vid))
        view.connect("notify::title", lambda *_a: self._changed(vid))
        view.connect("load-changed", lambda *_a: self._changed(vid))
        view.connect("notify::is-loading", lambda *_a: self._changed(vid))
        view.connect("load-failed", lambda _v, _e, uri, err: self._on_load_failed(vid, uri, err))
        view.connect("web-process-terminated", lambda *_a: self.tabs.view_crashed(vid))
        view.connect("close", lambda _v: self.tabs.view_wants_close(vid))
        view.connect("create", lambda _v, action: self._on_create(vid, action))
        view.connect("decide-policy", lambda _v, decision, kind: self._on_decide(vid, decision, kind))
        view.connect("permission-request", lambda _v, request: self._on_permission(vid, request))
        view.connect("script-dialog", lambda _v, dialog: self._on_script_dialog(vid, dialog))
        view.connect("button-press-event", lambda _v, event: self._on_press(vid, event))
        view.connect("key-press-event", lambda _v, _e: self._note(vid, "key"))
        return bview

    def _changed(self, vid: str) -> None:
        if self.tabs is not None:
            self.tabs.view_changed(vid)

    def _note(self, vid: str, kind: str) -> bool:
        if self.tabs is not None:
            self.tabs.note_input(vid, kind)
        return False

    def _on_press(self, vid: str, event) -> bool:
        if event.type == self.tk.Gdk.EventType.BUTTON_PRESS:
            self._note(vid, "menu" if event.button == 3 else "button")
        return False

    def destroy(self, handle) -> None:
        view = handle.view
        self._views.pop(view, None)
        try:
            view.stop_loading()
        except Exception:  # noqa: BLE001
            pass
        self._overlay.remove(view)
        view.destroy()

    def load(self, handle, url: str) -> None:
        handle.view.load_uri(url)

    def nav(self, handle, do: str) -> None:
        view = handle.view
        {"back": view.go_back, "forward": view.go_forward, "reload": view.reload,
         "stop": view.stop_loading}[do]()

    def zoom(self, handle, step: int) -> bool:
        view = handle.view
        level = view.get_zoom_level()
        if step > 0:
            bigger = [z for z in _ZOOM_LEVELS if z > level + 0.001]
            target = bigger[0] if bigger else level
        else:
            smaller = [z for z in _ZOOM_LEVELS if z < level - 0.001]
            target = smaller[-1] if smaller else level
        view.set_zoom_level(target)
        return True

    def url_of(self, handle):
        return handle.view.get_uri()

    def state_of(self, handle) -> dict:
        view = handle.view
        return {"url": view.get_uri() or "", "title": view.get_title() or "",
                "loading": view.is_loading(), "back": view.can_go_back(),
                "forward": view.can_go_forward()}

    def run_script(self, handle, source: str) -> None:
        view = handle.view
        if hasattr(view, "evaluate_javascript"):
            view.evaluate_javascript(source, -1, None, None, None, None, None)
        else:
            view.run_javascript(source, None, None, None)

    @property
    def can_pick(self) -> bool:
        """Can a script's answer come back (`evaluate`)? Needs WebKit 2.40's
        `evaluate_javascript_finish`."""
        view_type = self.tk.WebKit2.WebView
        return hasattr(view_type, "evaluate_javascript_finish")

    @property
    def can_media(self) -> bool:
        """Do pages have getUserMedia here (D1810)? Read off a new settings
        object: the tabs' views keep WebKit's own default (`make_view`)."""
        try:
            return bool(self.tk.WebKit2.Settings().get_enable_media_stream())
        except Exception:  # noqa: BLE001 - a WebKit without it
            return False

    @property
    def can_share(self) -> bool:
        """…and getDisplayMedia: the same setting, on a WebKit whose
        permission request can say it is for the screen."""
        request = getattr(self.tk.WebKit2, "UserMediaPermissionRequest", None)
        return self.can_media and hasattr(request, "is_for_display_device")

    def evaluate(self, handle, source: str, done) -> None:
        """Run ``source`` in the view's top frame, in a world of its own (the
        page's scripts cannot reach what the script reads through), and call
        ``done`` with its string answer, or None when it has none."""
        def finished(view, result, _data=None):
            try:
                value = view.evaluate_javascript_finish(result)
                done(value.to_string() if value is not None and value.is_string() else None)
            except Exception as error:  # noqa: BLE001 - a page that went away
                self._log(f"browser evaluate failed: {error!r}")
                done(None)

        handle.view.evaluate_javascript(source, -1, "fused-pick", None, None, finished, None)

    def inspector(self, handle) -> None:
        handle.view.get_inspector().show()

    def snapshot(self, handle, done) -> None:
        wk = self.tk.WebKit2

        def finished(view, result, _data=None):
            try:
                surface = view.get_snapshot_finish(result)
                buf = io.BytesIO()
                surface.write_to_png(buf)
                done(buf.getvalue())
            except Exception as error:  # noqa: BLE001 - a view with nothing to show
                self._log(f"browser snapshot failed: {error!r}")
                done(None)

        handle.view.get_snapshot(wk.SnapshotRegion.VISIBLE, wk.SnapshotOptions.NONE,
                                 None, finished, None)

    # ---- placement and layering -----------------------------------------------------

    def place(self, handle, frame, holes, block: bool, dim) -> None:
        view = handle.view
        x, y, w, h = (int(round(v)) for v in frame)
        w, h = max(1, w), max(1, h)
        handle.frame, handle.holes, handle.block, handle.dim = (x, y, w, h), list(holes), block, dim
        # The request is what WebKit sizes and paints its page to (without it
        # the view stays blank); `get-child-position` makes it exact.
        view.set_size_request(w, h)
        handle.visible = True
        # A view is shown only where its cut-out can be drawn: without the
        # clip (no pycairo) the page would cover the app's own menus.
        covered = bool(holes) or block or dim is not None
        if self._cairo is None and covered:
            view.hide()
        else:
            view.show()
        self._overlay.set_overlay_pass_through(view, block)
        self._overlay.queue_resize()
        self._reshape(handle)
        view.queue_draw()

    def _child_position(self, _overlay, child, allocation) -> bool:
        """Exactly the slot's rectangle, whatever the page's natural size."""
        bview = self._views.get(child)
        if bview is None or bview.frame is None:
            return False
        allocation.x, allocation.y, allocation.width, allocation.height = bview.frame
        return True

    def hide(self, handle) -> None:
        handle.visible = False
        handle.frame = None
        handle.view.hide()

    def _draw(self, handle, cr) -> bool:
        """The view's own paint, with the page cut away under the holes and
        the modal scrim laid over the rest. GTK restores the cairo state after
        each draw handler, so the cut-out cannot be set up in one handler and
        used by WebKit's own: this handler paints the page itself (the class
        draw) inside the cut-out and stops the emission."""
        if self._cairo is None or (not handle.holes and handle.dim is None):
            return False
        alloc = handle.view.get_allocation()
        webview = self.tk.WebKit2.WebView
        self._paint_cut(handle, cr, lambda c: webview.do_draw(handle.view, c),
                        alloc.width, alloc.height)
        return True

    def _paint_cut(self, handle, cr, paint, width: int, height: int) -> None:
        """``paint(cr)`` and the scrim, shown everywhere except the union of
        the holes (overlapping holes cut away once, not twice)."""
        cairo = self._cairo
        cr.save()
        if handle.holes:
            cr.push_group()
            cr.set_source_rgba(0, 0, 0, 1)
            cr.rectangle(0, 0, width, height)
            cr.fill()
            cr.set_operator(cairo.OPERATOR_CLEAR)
            for x, y, w, h, r in handle.holes:
                _round_rect(cr, x, y, w, h, r)
                cr.fill()
            visible = cr.pop_group()
            cr.push_group()
        paint(cr)
        if handle.dim is not None:
            r, g, b, a = handle.dim
            cr.set_source_rgba(r / 255, g / 255, b / 255, a)
            cr.rectangle(0, 0, width, height)
            cr.fill()
        if handle.holes:
            cr.pop_group_to_source()
            cr.mask(visible)
        cr.restore()

    def _reshape(self, handle) -> None:
        """The view's pointer: its box minus the holes' rectangles."""
        if self._cairo is None:
            return
        view = handle.view
        gdk_window = view.get_window()
        if gdk_window is None:
            return
        alloc = view.get_allocation()
        windows = [gdk_window]
        parent = view.get_parent_window()
        # The overlay's own window for this child, never the toplevel's or the
        # shell's: only one that is exactly the child's box.
        if parent is not None and parent is not self._win.window.get_window() \
                and parent.get_width() == alloc.width and parent.get_height() == alloc.height:
            windows.append(parent)
        if not handle.holes and not handle.shaped:
            return
        handle.shaped = bool(handle.holes)
        cairo = self._cairo
        region = cairo.Region(cairo.RectangleInt(0, 0, alloc.width, alloc.height))
        if handle.holes:
            for x, y, w, h, _r in handle.holes:
                x0, y0 = int(x), int(y)
                x1, y1 = int(x + w + 0.999), int(y + h + 0.999)
                region.subtract(cairo.Region(cairo.RectangleInt(x0, y0, x1 - x0, y1 - y0)))
        for window in windows:
            window.input_shape_combine_region(region, 0, 0)

    # ---- keyboard --------------------------------------------------------------------

    def focus_view(self, handle) -> None:
        handle.view.grab_focus()

    def focus_shell(self) -> None:
        self._win.view.grab_focus()

    def holds_keyboard(self, handle) -> bool:
        return handle.view.has_focus()

    def focused_view(self):
        """The `_BView` that has the keyboard, or None."""
        for bview in self._views.values():
            if bview.visible and bview.view.has_focus():
                return bview
        return None

    def default_key(self, combo: str) -> None:
        if combo == "ctrl+w":
            self._win.window.close()

    # ---- the web page's own message --------------------------------------------------

    def _on_page_message(self, vid: str, result) -> None:
        try:
            body = message_text(result)
        except Exception:  # noqa: BLE001
            return
        href = bp.web_page_message(body)
        if href is not None and self.tabs is not None:
            self.tabs.view_icon(vid, href)

    # ---- navigation ------------------------------------------------------------------

    def _on_load_failed(self, vid: str, uri, error) -> bool:
        domain = str(getattr(error, "domain", "") or "")
        code = int(getattr(error, "code", 0) or 0)
        cancelled = ("network" in domain and code == 302) or ("policy" in domain and code == 102)
        self.tabs.view_failed(vid, bp.ERR_ABORTED if cancelled else code, uri,
                              getattr(error, "message", "") or "")
        return False

    def _on_decide(self, vid: str, decision, kind) -> bool:
        wk = self.tk.WebKit2
        T = wk.PolicyDecisionType
        if kind in (T.NAVIGATION_ACTION, T.NEW_WINDOW_ACTION):
            action = decision.get_navigation_action()
            url = action.get_request().get_uri()
            ctrl = bool(action.get_modifiers() & self.tk.Gdk.ModifierType.CONTROL_MASK)
            popup = kind == T.NEW_WINDOW_ACTION
            modifier = ctrl or action.get_mouse_button() == 2
            if popup and not modifier and not bp.is_web_url(url) \
                    and bp.popup_action(url) == "tab":
                # `window.open()` with no address yet: `create` follows, and
                # the page sets the popup's location afterwards.
                decision.use()
                return True
            verdict = bp.nav_action(
                url, is_main_frame=True, has_target_frame=not popup,
                wants_download=False, new_tab_modifier=modifier,
                user_gesture=action.is_user_gesture())
            if verdict == "allow":
                decision.use()
            elif verdict == "new_tab":
                if popup and not modifier and bp.popup_action(url) == "tab":
                    # `target=_blank` / `window.open`: `create` follows and
                    # makes the opener's popup (its window.opener kept).
                    decision.use()
                else:
                    decision.ignore()
                    self.tabs.open_tab(url, vid)
            elif verdict == "ask_external":
                decision.ignore()
                self.after(0, lambda: self.ask_external(url))
            else:
                decision.ignore()
            return True
        if kind == T.RESPONSE:
            if not decision.is_main_frame_main_resource():
                decision.use()
                return True
            headers = decision.get_response().get_http_headers()
            disposition = headers.get_one("Content-Disposition") if headers else None
            if window_policy.response_action(
                    is_main_frame=True, can_show_mime=decision.is_mime_type_supported(),
                    content_disposition=disposition) == "download":
                decision.download()
            else:
                decision.use()
            return True
        return False

    def _on_create(self, vid: str, action):
        url = action.get_request().get_uri()
        handle = self.tabs.popup(vid, url)
        return handle.view if handle is not None else None

    # ---- links to other apps, permissions, dialogs -----------------------------------

    def ask_external(self, url: str) -> None:
        Gtk = self.tk.Gtk
        scheme = bp.scheme_of(url)
        dialog = Gtk.MessageDialog(transient_for=self._win.window, modal=True,
                                   message_type=Gtk.MessageType.QUESTION,
                                   text=f"Open this “{scheme}” link in another app?")
        dialog.format_secondary_text(url[:300])
        dialog.add_button("Cancel", Gtk.ResponseType.CANCEL)
        dialog.add_button("Open", Gtk.ResponseType.OK)
        answer = dialog.run()
        dialog.destroy()
        if answer == Gtk.ResponseType.OK:
            self.open_external(url)

    def ask_permission(self, question: str, done) -> None:
        Gtk = self.tk.Gtk
        dialog = Gtk.MessageDialog(transient_for=self._win.window, modal=False,
                                   message_type=Gtk.MessageType.QUESTION, text=question)
        dialog.add_button("Don’t Allow", Gtk.ResponseType.CANCEL)
        dialog.add_button("Allow", Gtk.ResponseType.OK)

        def responded(d, response):
            d.destroy()
            done(response == Gtk.ResponseType.OK)

        dialog.connect("response", responded)
        dialog.show()

    def _on_permission(self, vid: str, request) -> bool:
        kinds = _permission_kinds(request)
        if not kinds:
            request.deny()
            return True

        def done(allowed: bool) -> None:
            if allowed:
                request.allow()
            else:
                request.deny()

        # True keeps the request open: it is answered when the reader does.
        self.tabs.decide_permissions(kinds, self._origin_of(vid), vid, done)
        return True

    def _origin_of(self, vid: str):
        for bview in self._views.values():
            if bview.id == vid:
                return bview.view.get_uri()
        return None

    def _on_script_dialog(self, vid: str, dialog) -> bool:
        Gtk, wk = self.tk.Gtk, self.tk.WebKit2
        T = wk.ScriptDialogType
        kind = dialog.get_dialog_type()
        if kind not in (T.ALERT, T.CONFIRM, T.PROMPT):
            return False  # before-unload: WebKit's own
        if not self.tabs.dialog_allowed(vid):
            if kind == T.CONFIRM:
                dialog.confirm_set_confirmed(False)
            return True
        host = bp.host_of(self._origin_of(vid))
        box = Gtk.MessageDialog(transient_for=self._win.window, modal=True,
                                message_type=Gtk.MessageType.INFO,
                                text=f"{host} says" if host else "This page says")
        box.format_secondary_text(str(dialog.get_message()))
        if kind != T.ALERT:
            box.add_button("Cancel", Gtk.ResponseType.CANCEL)
        box.add_button("OK", Gtk.ResponseType.OK)
        box.set_default_response(Gtk.ResponseType.OK)
        area = box.get_message_area()
        entry = None
        if kind == T.PROMPT:
            entry = Gtk.Entry()
            entry.set_text(dialog.prompt_get_default_text() or "")
            entry.set_activates_default(True)
            area.pack_start(entry, False, False, 0)
        mute = None
        if self.tabs.dialog_shown(vid):
            mute = Gtk.CheckButton(label="Don’t let this page show more dialogs")
            area.pack_start(mute, False, False, 0)
        area.show_all()
        answer = box.run()
        ok = answer == Gtk.ResponseType.OK
        if mute is not None and mute.get_active():
            self.tabs.mute_dialogs(vid)
        if kind == T.CONFIRM:
            dialog.confirm_set_confirmed(ok)
        elif kind == T.PROMPT and ok:
            # Cancel leaves the text unset: the page's prompt() returns null.
            dialog.prompt_set_text(entry.get_text())
        box.destroy()
        return True

    # ---- downloads -----------------------------------------------------------------------

    def download_started(self, download) -> bool:
        """A download of one of this window's views: True when it is this
        window's to decide (allowed or cancelled)."""
        view = download.get_web_view()
        bview = self._views.get(view) if view is not None else None
        if bview is None:
            return False
        if not self.tabs.download_allowed(bview.id):
            download.cancel()
        return True

    def has_view(self, webview) -> bool:
        return webview in self._views

    def close_all_views(self) -> None:
        if self.tabs is not None:
            self.tabs.close_all()


def _permission_kinds(request) -> list[str]:
    """What a web page's permission request asks for, one kind each (a
    camera-and-microphone request is two); empty for a request that is
    refused outright."""
    name = type(request).__name__
    if "UserMedia" in name:
        def asks(method: str) -> bool:
            return bool(getattr(request, method, lambda: False)())

        kinds = []
        if asks("is_for_display_device"):
            kinds.append("screen")
        elif asks("is_for_video_device"):
            kinds.append("camera")
        if asks("is_for_audio_device"):
            kinds.append("microphone")
        return kinds
    if "Geolocation" in name:
        return ["geolocation"]
    if "Clipboard" in name:
        return ["clipboard"]
    return []  # notifications and anything unknown: refused


def _round_rect(cr, x: float, y: float, w: float, h: float, r: float) -> None:
    import math

    r = max(0.0, min(r, w / 2, h / 2))
    cr.new_sub_path()
    cr.arc(x + w - r, y + r, r, -math.pi / 2, 0)
    cr.arc(x + w - r, y + h - r, r, 0, math.pi / 2)
    cr.arc(x + r, y + h - r, r, math.pi / 2, math.pi)
    cr.arc(x + r, y + r, r, math.pi, 3 * math.pi / 2)
    cr.close_path()


def combo_of_event(tk, event) -> str | None:
    """`browser_policy`'s spelling of a GDK key-press event, or None."""
    Gdk = tk.Gdk
    state = event.state
    keyval = Gdk.keyval_to_lower(event.keyval)
    code = Gdk.keyval_to_unicode(keyval)
    if not code:
        return None
    return gdk_combo(chr(code), bool(state & Gdk.ModifierType.CONTROL_MASK),
                     bool(state & Gdk.ModifierType.SHIFT_MASK),
                     bool(state & Gdk.ModifierType.MOD1_MASK),
                     bool(state & Gdk.ModifierType.SUPER_MASK))
