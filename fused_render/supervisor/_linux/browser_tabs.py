"""Browser tabs on Linux (SPEC §58, D1762): the pure half of the native side.

One `BrowserTabs` per window of the Linux window host. It speaks the same
protocol as macOS's `browser_views.BrowserViews` — the host document's
messages in (`message`), `fused:browser-native` events out — and the same
rules (`browser_policy`), so the frontend is unchanged. What differs is the
engine: each tab's page is one more WebKitGTK web view laid over the shell
view's slot, which `browser_gtk.GtkBrowserBackend` enacts.

This module imports no toolkit. Everything it asks of the toolkit goes
through ``backend``, whose methods (all called on the GTK thread) are:

``emit(script)``                       run ``script`` in the shell view
``metrics() -> (w, h, scale)``         the shell view's size and device scale
``make_view(vid, profile, related)``   a hidden web view or None (``related``:
                                       a popup's opener handle)
``destroy(handle)``                    close a view and take it out of the window
``load(handle, url)`` / ``nav(handle, do)``  ``back forward reload stop``
``zoom(handle, step) -> bool``
``url_of(handle)`` / ``state_of(handle)``  the view's address; its url, title,
                                       loading, back and forward
``profiles``                           whether tabs of one profile share cookies
                                       apart from other profiles' (`hello`)
``place(handle, frame, holes, block, dim)``  show it there, cut out at ``holes``
``hide(handle)``
``focus_view(handle)`` / ``focus_shell()``
``holds_keyboard(handle) -> bool``
``run_script(handle, source)``
``snapshot(handle, done)``             ``done(png_bytes | None)``
``can_pick`` / ``evaluate(handle, source, done)``  run a script in the top frame
                                       in a world of its own; ``done(str | None)``
``inspector(handle)``
``ask_permission(question, done)``     ``done(bool)``, answered later
``ask_external(url)`` / ``open_external(url)``
``after(delay_s, fn)``
``default_key(combo)``                 what the window does with a key the host left

and the toolkit calls back into the controller as views report
(`view_changed`, `view_icon`, `view_failed`, `view_crashed`,
`view_wants_close`, `popup`, `note_input`, `download_allowed`,
`decide_permission`, `dialog_*`).
"""
from __future__ import annotations

import base64
import json
import logging
import time

from fused_render import browser_caps as bc
from fused_render import browser_policy as bp
from fused_render import window_policy

logger = logging.getLogger(__name__)

#: How long a popup's view waits for the host to adopt it as a tab.
ADOPT_TTL_S = 20.0
#: How long the host has to answer a forwarded key.
KEY_ANSWER_S = 3.0
MAX_WAITING_POPUPS = 4
MAX_VIEWS_FOR_POPUPS = 48
#: Icon reports a page may make per address.
ICON_REPORTS = 4


def gdk_combo(char, ctrl: bool, shift: bool, alt: bool, meta: bool = False) -> str | None:
    """The protocol's spelling (`ctrl+shift+t`) of a GDK key press: ``char``
    is the key's printable character with Shift undone (``Gdk.keyval_to_unicode``
    of the level-0 keyval), the booleans the held modifiers. None for a press
    that is never forwarded (`browser_policy.combo_of`). A Linux shell takes
    Control where macOS takes ⌘ (`isMod`); the Super key is spelt ``meta``."""
    flags = (bp._MODIFIERS[0][0] if meta else 0) | (bp._MODIFIERS[1][0] if ctrl else 0) \
        | (bp._MODIFIERS[2][0] if alt else 0) | (bp._MODIFIERS[3][0] if shift else 0)
    return bp.combo_of(char, flags)


class _Entry:
    """One web view of a window."""

    __slots__ = ("id", "handle", "profile", "shown", "deadline", "last_state", "was_loading",
                 "queued", "probed", "icon", "icon_budget", "held", "touched", "menu_until",
                 "free_download", "download_press", "dialogs", "muted", "asked", "frame",
                 "chat")

    def __init__(self, vid: str, handle, profile) -> None:
        self.id, self.handle, self.profile = vid, handle, profile
        self.shown = False
        # Set while the view waits for the host to adopt it (a popup).
        self.deadline: float | None = None
        self.last_state: dict | None = None
        self.was_loading = False
        self.queued = False
        self.probed: str | None = None
        self.icon: str | None = None
        self.icon_budget = ICON_REPORTS
        # A failure or crash reported while no tab had adopted the view yet.
        self.held: dict | None = None
        # When the reader last pressed a key or a button in this page, and
        # until when a right-click's menu may still open a tab.
        self.touched = 0.0
        self.menu_until = 0.0
        # Per address: one download nobody pressed for, the dialogs shown,
        # "no more dialogs from this page".
        self.free_download = True
        self.download_press = 0.0
        self.dialogs = 0
        self.muted = False
        self.asked: str | None = None
        self.frame = None
        self.chat: str | None = None


class BrowserTabs:
    """The web views of one window's browser tabs, driven by its host
    document's messages (`message`)."""

    def __init__(self, backend, *, port: int, allowed, now=time.monotonic) -> None:
        self.backend, self.port, self._allowed, self._now = backend, port, allowed, now
        #: The host said hello: views may exist, and the window's external
        #: links open as tabs (`open_tab`).
        self.enabled = False
        self._views: dict[str, _Entry] = {}
        self._keys: frozenset[str] = frozenset()
        self._pending_keys: dict[int, str] = {}
        self._key_seq = 0
        self._popup_seq = 0
        # A `load` asked for a view the next sync will make.
        self._first_loads: dict[str, str] = {}
        # A site's answers, by browser profile, origin and kind, for as long
        # as the window lives — and the questions on their way to the reader.
        self._permissions: dict[tuple[str | None, str, str], bool] = {}
        self._asking: dict[tuple[str | None, str, str], list] = {}
        # A `focus` the host asked for that could not be given yet (the view
        # was not made or not on screen): given when it is (`_settle`).
        self._focus_pending: str | None = None
        self._front: str | None = None

    # ---- the host document's messages ----------------------------------------------

    def message(self, body) -> None:
        msg = bp.parse_message(body if isinstance(body, str) else None)
        if msg is None:
            logger.debug("browser message dropped")
            return
        op = msg["op"]
        if op == "hello" and not self._allowed():
            logger.info("browser hello with browser tabs off: refused")
            op = "bye"
        if op == "hello":
            # A new host document: whatever an earlier one showed is gone.
            self.close_all()
            self.enabled = True
            self._keys = frozenset(msg["keys"])
            # The chat's tools and Listen need the Chromium engine (D1762): never
            # here, so nothing of theirs is asked or imported in this process.
            caps = bc.host_caps(bc.WEBKITGTK, drive=False, recogniser=False,
                                media=getattr(self.backend, "can_media", False),
                                share=getattr(self.backend, "can_share", False))
            self._emit(bp.hello_event(self.backend.profiles, getattr(self.backend, "can_pick", False), caps))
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
            self.backend.open_external(msg["url"])
        elif op == "devtools":
            entry = self._views.get(msg["id"])
            if entry is not None:
                self.backend.inspector(entry.handle)
        elif op == "shot":
            self._shot(msg["id"], msg["n"])
        elif op == "pick":
            self._pick(msg)
        elif op == "key":
            self._key_answer(msg["n"], msg["handled"])
        else:
            self._other(msg)
        # Nothing records the person's browsing on Linux ("Learn from my browsing" needs the Chromium engine's DevTools).

    def _other(self, msg: dict) -> None:
        """An op this controller does not answer (`listen`, `perm`): a host
        that can says so in its capabilities and overrides this."""

    def _sync(self, msg: dict) -> None:
        width, height, backing = self.backend.metrics()
        factor = bp.scale_factor(msg["dpr"], backing) if msg["dpr"] else 1.0
        wanted = set()
        for spec in msg["views"]:
            entry = self._views.get(spec["id"])
            if entry is None:
                if bp.is_native_id(spec["id"]):
                    # A popup's view the host wants to adopt, and it is gone:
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
            adopted = entry.deadline is not None
            entry.deadline = None
            wanted.add(entry.id)
            self._place(entry, spec, factor, width, height)
            if adopted:
                self._retell(entry)
        self._front = msg.get("front")
        now = self._now()
        for vid in [v for v in self._views if v not in wanted]:
            deadline = self._views[vid].deadline
            if deadline is None or deadline < now:
                self._close(vid)

    def _create(self, vid: str, url: str | None, profile: str | None = None,
                related=None) -> _Entry | None:
        try:
            handle = self.backend.make_view(vid, profile, related)
        except Exception:  # noqa: BLE001 - a tab without its page, never a dead window
            logger.exception("browser view %s failed to build", vid)
            return None
        if handle is None:
            return None
        entry = _Entry(vid, handle, profile)
        self._views[vid] = entry
        if url:
            self._load(entry, url)
        logger.info("browser view %s opened (%s)", vid, bp.host_of(url) or "blank")
        return entry

    def _load(self, entry: _Entry, url: str) -> None:
        entry.asked = url
        self.backend.load(entry.handle, url)

    def _place(self, entry: _Entry, spec: dict, factor: float, width: float, height: float) -> None:
        frame = bp.view_frame(spec["rect"], factor, width, height)
        if frame is None:
            self._hide(entry)
            return
        holes = bp.local_holes(frame, spec["holes"], factor)
        entry.frame = frame
        self.backend.place(entry.handle, frame, holes, bool(spec["block"]), spec["dim"])
        if not entry.shown:
            entry.shown = True
            self._settle(entry)

    def _hide(self, entry: _Entry) -> None:
        """Off screen (its tab is not the shown one, its page failed to load,
        the host document is reloading). The keyboard it held goes to the
        shell's own page, never to nobody."""
        entry.frame = None
        if not entry.shown:
            return
        entry.shown = False
        had_keyboard = self.backend.holds_keyboard(entry.handle)
        self.backend.hide(entry.handle)
        if had_keyboard:
            self._focus(None)

    def _nav(self, msg: dict) -> None:
        entry = self._views.get(msg["id"])
        if entry is None:
            if msg["do"] == "load" and not bp.is_native_id(msg["id"]):
                # Asked a frame before the sync that makes the view: that
                # address is its first page.
                if len(self._first_loads) >= 16:
                    self._first_loads.clear()
                self._first_loads[msg["id"]] = msg["url"]
            return
        do = msg["do"]
        if do == "load":
            self._load(entry, msg["url"])
        elif do in ("zoom_in", "zoom_out"):
            self._zoom(entry, 1 if do == "zoom_in" else -1)
        else:
            self.backend.nav(entry.handle, do)

    def _zoom(self, entry: _Entry, step: int, dry: bool = False) -> bool:
        """One step of page zoom on ``entry``'s view (``dry``: whether it
        would). Only a web page zooms: a blank view has nothing to scale.
        WebKitGTK keeps the level per view, not per site."""
        if not bp.is_web_url(self.backend.url_of(entry.handle) or entry.asked):
            return False
        return True if dry else bool(self.backend.zoom(entry.handle, step))

    def zoom_keyboard_view(self, step: int, dry: bool = False) -> bool:
        """Ctrl+ / Ctrl−: a step of zoom on the web view that has the
        keyboard; False (nothing done) when none has it or it cannot zoom."""
        if not self.enabled:
            return False
        holder = next((e for e in self._views.values()
                       if e.shown and self.backend.holds_keyboard(e.handle)), None)
        return holder is not None and self._zoom(holder, step, dry)

    def _focus(self, vid: str | None) -> None:
        self._focus_pending = None
        if vid is None:
            self.backend.focus_shell()
            return
        entry = self._views.get(vid)
        if entry is None or not entry.shown:
            # Not made yet (a new tab's page asks a frame before its first
            # `sync`) or not on screen: given when it is (`_settle`).
            self._focus_pending = vid
            return
        self.backend.focus_view(entry.handle)

    def _settle(self, entry: _Entry) -> None:
        if self._focus_pending == entry.id and entry.shown:
            self._focus(entry.id)

    def _shot(self, vid: str, n: int) -> None:
        """A picture of view ``vid`` as it is now, answered with a `shot`
        event: its page shows it in the view's place while a comment round
        is on. Always answered, ``data`` None when there is no picture."""
        entry = self._views.get(vid)
        if entry is None or not entry.shown:
            self._emit(bp.shot_event(vid, n, None, "no view"))
            return

        def done(png) -> None:
            try:
                if not png:
                    self._emit(bp.shot_event(vid, n, None, "failed"))
                    return
                self._emit(bp.shot_event(
                    vid, n, json.dumps({"data": base64.b64encode(png).decode("ascii")}), None))
            except Exception:  # noqa: BLE001 - inside a toolkit callback
                logger.debug("browser view %s: picture not delivered", vid, exc_info=True)

        try:
            self.backend.snapshot(entry.handle, done)
        except Exception:  # noqa: BLE001 - the page stays live
            logger.debug("browser view %s: picture failed", vid, exc_info=True)
            self._emit(bp.shot_event(vid, n, None, "failed"))

    def _pick(self, msg: dict) -> None:
        """The element of view ``msg['id']`` at a point, answered with a `pick`
        event (`bp.pick_event`) that has ``el`` None when there is none. Always
        answered: the page asks while a comment round is on a tab's picture
        (BT-13), when the view itself is hidden behind that picture and its
        document still answers, and falls back to a spot on any answer
        without an element."""
        vid, n = msg["id"], msg["n"]
        entry = self._views.get(vid)
        if entry is None or not getattr(self.backend, "can_pick", False):
            self._emit(bp.pick_event(vid, n, None))
            return

        def done(value) -> None:
            try:
                self._emit(bp.pick_event(vid, n, value))
            except Exception:  # noqa: BLE001 - inside a toolkit callback
                logger.debug("browser view %s: pick not delivered", vid, exc_info=True)

        try:
            self.backend.evaluate(entry.handle, bp.pick_script(msg["x"], msg["y"], msg["w"]), done)
        except Exception:  # noqa: BLE001 - the page falls back to a spot
            logger.debug("browser view %s: pick failed", vid, exc_info=True)
            self._emit(bp.pick_event(vid, n, None))

    # ---- native → page --------------------------------------------------------------

    def _emit(self, detail: dict) -> bool:
        try:
            self.backend.emit(bp.event_script(detail))
            return True
        except Exception:  # noqa: BLE001 - the host document is going away
            logger.debug("browser event not delivered", exc_info=True)
            return False

    def view_changed(self, vid: str) -> None:
        """A view's title, address, loading or history changed (several
        change in one turn of a navigation): one `state` event per turn, and
        only when something differs."""
        entry = self._views.get(vid)
        if entry is None or entry.queued:
            return
        entry.queued = True
        self.backend.after(0, lambda: self._flush_state(vid))

    def _flush_state(self, vid: str) -> None:
        entry = self._views.get(vid)
        if entry is None:
            return
        entry.queued = False
        try:
            view = self.backend.state_of(entry.handle)
            loading = bool(view["loading"])
            state = bp.state_event(vid, view["url"], view["title"], loading,
                                   view["back"], view["forward"])
        except Exception:  # noqa: BLE001 - the view is closing
            return
        if state != entry.last_state:
            entry.last_state = state
            self._emit(state)
        self._settle(entry)
        done = entry.was_loading and not loading
        # Ask the page for its icon when the view is on a new address and
        # once more when it has loaded (an icon a script set late).
        url = state["url"]
        if bp.is_web_url(url) and (done or url != entry.probed):
            if url != entry.probed:
                # Another address: its icon is told afresh, and what is
                # counted per page starts over.
                entry.icon = None
                entry.icon_budget = ICON_REPORTS
                entry.free_download = True
                entry.dialogs = 0
                entry.muted = False
            entry.probed = url
            try:
                self.backend.run_script(entry.handle, bp.FAVICON_SCRIPT)
            except Exception:  # noqa: BLE001
                logger.debug("icon probe failed", exc_info=True)
        entry.was_loading = loading

    def _retell(self, entry: _Entry) -> None:
        """A tab's page just adopted this view (a popup): everything the view
        reported before the page existed went to nobody, so its address,
        title, icon and any failure are told again."""
        entry.last_state = None
        self.view_changed(entry.id)
        if entry.icon:
            self._emit({"type": "icon", "id": entry.id, "href": entry.icon})
        held, entry.held = entry.held, None
        if held:
            self._emit(held)

    def view_icon(self, vid: str, href: str) -> None:
        """A page's word on where its icon is — a few per address, and never
        one on the app's own server (the shell would GET it as itself)."""
        entry = self._views.get(vid)
        if entry is None or entry.icon == href or entry.icon_budget <= 0:
            return
        if window_policy.classify(href, self.port) == "app":
            return
        entry.icon_budget -= 1
        entry.icon = href
        self._emit({"type": "icon", "id": vid, "href": href})

    def view_failed(self, vid: str, code: int, url: str | None, text: str) -> None:
        entry = self._views.get(vid)
        if entry is None or code == bp.ERR_ABORTED:
            return
        logger.info("browser view %s: load failed (%s %s)", vid, code, text)
        self._tell(entry, bp.fail_event(vid, url, code, text))

    def view_crashed(self, vid: str) -> None:
        entry = self._views.get(vid)
        if entry is not None:
            logger.warning("browser view %s: web process died", vid)
            self._tell(entry, {"type": "crash", "id": vid})

    def _tell(self, entry: _Entry, detail: dict) -> None:
        """A failure or a crash: to the view's page — kept for it while the
        view still waits for its tab (`_retell`)."""
        if entry.deadline is not None:
            entry.held = detail
        else:
            self._emit(detail)

    def view_wants_close(self, vid: str) -> None:
        """The page called `window.close()`, or a popup was abandoned before
        it loaded: the host closes the tab; a view it never adopted goes now."""
        entry = self._views.get(vid)
        if entry is None:
            return
        if entry.deadline is not None:
            self._close(vid)
        self._emit({"type": "close", "id": vid})

    # ---- new tabs asked for from the native side ---------------------------------------

    def open_tab(self, url: str | None, source: str | None = None) -> bool:
        """Open ``url`` as a new browser tab of this window, asked by web
        view ``source`` (a ctrl-click, a `target=_blank` link), which needs a
        press of the reader's in that page first (`_spend_press`). False when
        no tab is asked for: the caller does what it did before."""
        if not self.enabled or not bp.is_web_url(url):
            return False
        if source is not None and not self._spend_press(source):
            logger.info("browser view %s: a tab without a press refused", source)
            return False
        return self._emit(bp.open_event(url, None, source, self._profile_of(source)))

    def _profile_of(self, vid: str | None) -> str | None:
        entry = self._views.get(vid) if vid is not None else None
        return entry.profile if entry is not None else None

    def popup(self, source: str, url: str | None):
        """A web page's `window.open` / `target=_blank`: the view for it,
        made now so the opener keeps its handle, and a tab asked of the host
        (which adopts the view by its id); None for no popup — a scheme no
        tab shows, a page nobody pressed anything in, or too many waiting."""
        if not self.enabled or bp.popup_action(url) != "tab":
            return None
        now = self._now()
        waiting = sum(1 for e in self._views.values()
                      if e.deadline is not None and e.deadline >= now)
        if waiting >= MAX_WAITING_POPUPS or len(self._views) >= MAX_VIEWS_FOR_POPUPS:
            logger.info("browser view %s: popup refused (%s views, %s waiting)",
                        source, len(self._views), waiting)
            return None
        if not self._spend_press(source):
            logger.info("browser view %s: popup without a press refused", source)
            return None
        opener = self._views.get(source)
        profile = opener.profile if opener is not None else None
        self._popup_seq += 1
        vid = f"p{self._popup_seq}"
        entry = self._create(vid, None, profile, related=opener.handle if opener else None)
        if entry is None:
            if bp.is_web_url(url):
                self._emit(bp.open_event(url, None, source, profile))
            return None
        entry.deadline = now + ADOPT_TTL_S
        self.backend.after(ADOPT_TTL_S + 1.0, lambda: self._reap(vid))
        self._emit(bp.open_event(url, vid, source, profile))
        return entry.handle

    def _reap(self, vid: str) -> None:
        entry = self._views.get(vid)
        if entry is not None and entry.deadline is not None and entry.deadline < self._now():
            logger.info("browser view %s: no tab adopted it", vid)
            self._close(vid)

    # ---- the reader's presses -------------------------------------------------------------

    def note_input(self, vid: str, kind: str) -> None:
        """A key press or a mouse button going down in web view ``vid``
        (``kind``: ``key``, ``button``, ``menu`` for a right-click): that
        page may open one tab or start a download for a few seconds."""
        entry = self._views.get(vid)
        if entry is None:
            return
        now = self._now()
        entry.touched = now
        if kind == "menu":
            entry.menu_until = now + bp.MENU_ACTIVATION_S

    def _spend_press(self, vid: str) -> bool:
        """May web view ``vid`` open a tab now? Yes once per press of the
        reader's in it: the press is spent."""
        entry = self._views.get(vid)
        if entry is None:
            return False
        if not bp.activated(self._now(), entry.touched, entry.menu_until):
            return False
        entry.touched = 0.0
        entry.menu_until = 0.0
        return True

    def download_allowed(self, vid: str) -> bool:
        """May web view ``vid`` save a file into ~/Downloads now? One the
        reader pressed for, and one per page nobody pressed for (a link that
        answers with a file after a redirect)."""
        entry = self._views.get(vid)
        if entry is None:
            return False
        if (entry.touched > 0 and entry.touched != entry.download_press
                and 0 <= self._now() - entry.touched <= bp.DOWNLOAD_INPUT_S):
            # One download per press (the press itself stays good for the
            # tab it may open).
            entry.download_press = entry.touched
            return True
        if entry.free_download:
            entry.free_download = False
            return True
        logger.info("browser view %s: a download nobody pressed for refused", vid)
        return False

    # ---- dialogs, permissions, links to other apps ----------------------------------------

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

    def decide_permission(self, kind: str, origin: str | None, vid: str | None, done) -> None:
        """A web page's permission request (from web view ``vid``): ``done(bool)``
        is called at once when the reader already said for that site (origin)
        and kind in that view's browser profile, else once they answer the
        one question asked for it (D1750). Requests for the same thing meanwhile
        wait on that one question. The answers last as long as the window."""
        question = bp.permission_prompt(kind, origin)
        if question is None:
            logger.info("%s permission request from %s -> deny", kind, bp.host_of(origin) or "?")
            done(False)
            return
        key = (self._profile_of(vid), bp.origin_key(origin), kind)
        if key in self._permissions:
            done(self._permissions[key])
            return
        waiting = self._asking.get(key)
        if waiting is not None:
            waiting.append(done)
            return
        self._asking[key] = [done]

        def answered(answer: bool) -> None:
            self._permissions[key] = bool(answer)
            logger.info("%s permission for %s -> %s", kind, key[1], "grant" if answer else "deny")
            for cb in self._asking.pop(key, []):
                cb(bool(answer))

        self.backend.ask_permission(question, answered)

    def decide_permissions(self, kinds, origin: str | None, vid: str | None, done) -> None:
        """A request for several kinds at once (camera and microphone): each
        kind is decided on its own, the reader is asked for every one they
        have not answered, and ``done(True)`` is called only when all are
        granted. The first refusal ends it."""
        remaining = list(kinds)

        def next_kind(allowed: bool = True) -> None:
            if not allowed or not remaining:
                done(bool(allowed) and not remaining)
                return
            self.decide_permission(remaining.pop(0), origin, vid, next_kind)

        next_kind()

    # ---- keys --------------------------------------------------------------------------

    def takes_key(self, combo: str | None, repeat: bool = False) -> bool:
        """A key-down on its way to the window's focus: True when the host
        owns that combo and a web view has the keyboard — the press is then
        the host's (`key` event), not the web page's."""
        if not self.enabled or not self._keys or combo is None or combo not in self._keys:
            return False
        if not any(e.shown and self.backend.holds_keyboard(e.handle) for e in self._views.values()):
            return False
        if repeat:
            return True  # held down: its first press was the one
        self._key_seq += 1
        n = self._key_seq
        self._pending_keys[n] = combo
        self._emit({"type": "key", "n": n, "combo": combo})
        self.backend.after(KEY_ANSWER_S, lambda: self._pending_keys.pop(n, None))
        return True

    def _key_answer(self, n: int, handled: bool) -> None:
        """The host's answer to a forwarded key: it used it, or it did not —
        then the window's own default for it runs (Ctrl+W with one tab left:
        close the window). A host that never answers gets no default."""
        combo = self._pending_keys.pop(n, None)
        if combo is None or handled:
            return
        self.backend.default_key(combo)

    # ---- for the window's own chrome -----------------------------------------------------

    def active(self):
        """The handle of the web view on screen, or None: what the window's
        Reload / Back / Forward act on."""
        for entry in self._views.values():
            if entry.deadline is None and entry.shown:
                return entry.handle
        return None

    def view_ids(self) -> list[str]:
        return [vid for vid, e in self._views.items() if e.deadline is None]

    def has_view(self, vid: str) -> bool:
        return vid in self._views

    def id_of(self, handle) -> str | None:
        for vid, entry in self._views.items():
            if entry.handle is handle:
                return vid
        return None

    # ---- teardown -----------------------------------------------------------------------

    def _close(self, vid: str) -> None:
        entry = self._views.pop(vid, None)
        if entry is None:
            return
        had_keyboard = entry.shown and self.backend.holds_keyboard(entry.handle)
        try:
            self.backend.destroy(entry.handle)
        except Exception:  # noqa: BLE001
            logger.debug("closing browser view failed", exc_info=True)
        if had_keyboard:
            # The keyboard went with it: the shell's own page takes it.
            self._focus(None)
        logger.info("browser view %s closed", vid)

    def close_all(self) -> None:
        for vid in list(self._views):
            self._close(vid)
        self._pending_keys.clear()
        self._first_loads.clear()
        self._focus_pending = None
        self._front = None

    def host_gone(self) -> None:
        """The host document reloaded or its web process died: its views go
        with it, and it says hello again when it is back."""
        self.close_all()
        self.enabled = False
        self._keys = frozenset()
