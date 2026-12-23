"""The camera and the microphone of a Chrome-backed tab (SPEC §58 BT-39,
D1813): the app's own question, the site's kept answers, the in-use marks.

A headless Chrome draws no permission prompt: a page's `getUserMedia` is
refused at once. So the page's request is held in the page (`PAGE_SCRIPT`,
at document start), the person is asked in the app (once per site and
profile, both kinds in one question: D1750, D1788), and only on a yes is
Chrome told to grant that origin (`Browser.setPermission`) and the page's own
call let through.

WHAT THE PAGE CAN DO TO THIS. It reaches this server by one DevTools binding
the script takes the moment Chrome sets it, but nothing depends on that being
secret: a message can only ASK. Who asks is
read from Chrome, not from the message: the document's own `location` (which
no script can replace) must be the origin the tab is on, else nothing is
asked, and a frame of another site gets what the tab's site was already
given. A grant names that origin only. A forged answer lets through a call
that Chrome still refuses. The in-use marks are the script's count of live
tracks: a page that beat it to a clean `getUserMedia` could hide one, which
the macOS engine's own count would not allow.

The screen is never shared here, and a location or clipboard request stays
refused: only `KINDS` are asked.
"""
from __future__ import annotations

import json
import logging
import os
import re
import sys
import time

from fused_render import browser_policy as bp

logger = logging.getLogger(__name__)

KINDS = ("camera", "microphone")
#: Tests only: Chrome's own fake camera and microphone, never the person's.
FAKE_ENV = "FUSED_RENDER_BROWSER_FAKE_MEDIA"
#: Chrome's word for an answer.
_SETTING = {"allow": "granted", "block": "denied", "ask": "prompt"}
#: Per run, so no page learns the names.
_BIND, _ANSWER = "__fm" + os.urandom(8).hex(), "__fa" + os.urandom(8).hex()
#: The page says what it captures every second; silent this long, it is gone.
USE_S = 5.0
_ORIGIN_RE = re.compile(r"https?://[^/\s]{1,255}")
#: (profile, origin) already told "allowed for this site" in this run (D1788).
_HINTED: set = set()

PAGE_SCRIPT = r"""(() => {
  // The binding is set by Chrome a moment after the document starts (`renew`):
  // taken as it is set, and never seen on the window.
  let tell = null, held = [];
  Object.defineProperty(window, "%BIND%", { configurable: true, get() {}, set(f) {
    if (typeof f !== "function") return;
    tell = f;
    for (const m of held.splice(0)) f(m);
  } });
  const say = (m) => { if (tell) tell(m); else if (held.length < 50) held.push(m); };
  const MD = window.MediaDevices && MediaDevices.prototype, T = window.MediaStreamTrack && MediaStreamTrack.prototype;
  if (!MD || !MD.getUserMedia || !T) return;
  const G = MD.getUserMedia, RA = Reflect.apply, J = JSON.stringify, later = setInterval.bind(window), stopIt = clearInterval.bind(window);
  const state = Object.getOwnPropertyDescriptor(T, "readyState").get, kindOf = Object.getOwnPropertyDescriptor(T, "kind").get;
  const tracksOf = MediaStream.prototype.getTracks, cloneT = T.clone, cloneS = MediaStream.prototype.clone;
  const waiting = new Map(), live = new Set(), mine = new WeakSet();
  let n = 0, timer = 0;
  const count = () => {
    let video = false, audio = false;
    for (const r of live) {
      const t = r.deref();
      if (!t || RA(state, t, []) === "ended") live.delete(r);
      else if (RA(kindOf, t, []) === "video") video = true;
      else audio = true;
    }
    say(J({ camera: video, microphone: audio }));
    if (!live.size) { stopIt(timer); timer = 0; }
  };
  const note = (t) => { mine.add(t); live.add(new WeakRef(t)); if (!timer) timer = later(count, 1000); };
  Object.defineProperty(window, "%ANSWER%", { value: (i, ok) => { const f = waiting.get(i); if (f) { waiting.delete(i); f(ok === true); } } });
  MD.getUserMedia = { getUserMedia(c) {
    const kinds = [];
    try { if (c && c.video) kinds.push("camera"); if (c && c.audio) kinds.push("microphone"); } catch (e) {}
    if (!kinds.length) return RA(G, this, arguments);
    const args = arguments;
    return new Promise((r) => { const i = ++n; waiting.set(i, r); say(J({ n: i, kinds })); }).then((ok) => {
      if (!ok) throw new DOMException("Permission denied", "NotAllowedError");
      return RA(G, this, args);
    }).then((s) => { for (const t of RA(tracksOf, s, [])) note(t); count(); return s; });
  } }.getUserMedia;
  T.clone = { clone() { const t = RA(cloneT, this, []); if (mine.has(this)) note(t); return t; } }.clone;
  MediaStream.prototype.clone = { clone() {
    const ours = RA(tracksOf, this, []).some((t) => mine.has(t)), s = RA(cloneS, this, []);
    if (ours) for (const t of RA(tracksOf, s, [])) note(t);
    return s;
  } }.clone;
})()""".replace("%BIND%", _BIND).replace("%ANSWER%", _ANSWER)


def launch_flags() -> list[str]:
    return ["--use-fake-device-for-media-stream"] if os.environ.get(FAKE_ENV) == "1" else []


def renew(page, session: str) -> None:
    """The binding for the documents of ``session`` as they are now. Chrome
    gives it to a NEW document only with `Runtime.enable`, which sites can
    detect (measured, Chrome 159): so it is set again after each navigation."""
    page.call("Runtime.removeBinding", {"name": _BIND}, session=session)
    page.call("Runtime.addBinding", {"name": _BIND}, session=session)


def prepare(page, session: str) -> None:
    """Before a document of ``session`` runs."""
    page.call("Page.addScriptToEvaluateOnNewDocument", {"source": PAGE_SCRIPT, "runImmediately": True}, session=session)
    renew(page, session)


class MediaSide:
    """`browser_chrome.ChromeTabs`' half for the page's camera and microphone
    and the bar's site permissions. On the tabs' thread."""

    # ---- the page's request

    def page_said(self, page, p: dict, session: str) -> None:
        """`Runtime.bindingCalled` of one document (``p``)."""
        ctx = p.get("executionContextId")
        if p.get("name") != _BIND or not isinstance(ctx, int):
            return
        try:
            msg = json.loads(str(p.get("payload"))[:1000])
        except ValueError:
            return
        if not isinstance(msg, dict):
            return
        if "n" not in msg:
            self._uses(page, (session, ctx), {k: msg.get(k) is True for k in KINDS})
            return
        n, kinds = msg.get("n"), msg.get("kinds")
        kinds = [k for k in KINDS if k in kinds] if isinstance(kinds, list) else []
        if isinstance(n, bool) or not isinstance(n, int) or not kinds:
            return
        docs = page.docs

        def reply(ok: bool) -> None:
            page.call("Runtime.evaluate", {"expression": "window[%s](%d, %s)" % (json.dumps(_ANSWER), n, json.dumps(ok)),
                                           "contextId": ctx}, session=session)

        def who(result, _error) -> None:
            origin = ((result or {}).get("result") or {}).get("value")
            if page.gone or page.docs != docs or not isinstance(origin, str) or not _ORIGIN_RE.fullmatch(origin):
                reply(False)
                return
            top = session == page.session and bp.origin_key(origin) == bp.origin_key(page.url)
            self._requested(page, kinds, origin if top else None, session, reply)

        page.call("Runtime.evaluate", {"expression": "location.origin", "contextId": ctx, "returnByValue": True}, who,
                  session=session)

    def _requested(self, page, kinds: list, origin: str | None, session: str, reply) -> None:
        """``origin`` None: a frame of another site, given only what the tab's
        site has already."""
        okey = bp.origin_key(page.url)
        said = self._said(page, okey, kinds)
        if origin is None or said is not None:
            if said and origin is not None:
                self._hint(page, okey, kinds)
                self._grant(page, origin, kinds, "allow", lambda: reply(True))
            else:
                reply(said is True)
            return
        question = bp.permission_question(kinds, origin)
        text = "macOS may ask you too, once." if sys.platform == "darwin" else ""
        if question is None or not page.ask(kind="permission", title=question, text=text, kinds=kinds):
            reply(False)
            return
        page.permission_asks[page.last_ask()] = (origin, kinds, reply)

    def permission_answered(self, page, key: str, ok: bool, kept: bool) -> None:
        """The person's answer (``kept``: one of the two buttons; a dialog
        that went without one refuses this request and keeps nothing)."""
        held = page.permission_asks.pop(key, None)
        if held is None:
            return
        origin, kinds, reply = held
        okey = bp.origin_key(origin)
        logger.info("browser view %s: %s for %s -> %s", page.vid, "+".join(kinds), okey,
                    "grant" if ok else "deny" if kept else "no answer")
        if not kept:
            reply(False)
            return
        state = "allow" if ok else "block"
        self._keep(page, okey, kinds, state)
        self._grant(page, origin, kinds, state, lambda: reply(ok))
        # The same question open elsewhere in this profile is answered with it.
        for other in list(page.chrome.pages):
            for k, (o, ks, r) in list(other.permission_asks.items()):
                said = other.tabs._said(other, okey, ks) if bp.origin_key(o) == okey else None
                if said is not None:
                    other.permission_asks.pop(k)
                    other.unask(k)
                    self._grant(other, o, ks, "allow" if said else "block", lambda r=r, s=said: r(s))

    # ---- the answers

    def _said(self, page, okey: str, kinds) -> bool | None:
        """The kept answer for all ``kinds`` (one no is a no), None: ask."""
        from fused_render.shell import browser_site_permissions as sp

        try:
            got = [sp.state(self._profile_of(page.vid), okey, k) for k in kinds]
        except Exception:  # noqa: BLE001 — unreadable: ask again
            logger.warning("browser: site permissions unreadable", exc_info=True)
            return None
        return False if "block" in got else True if all(s == "allow" for s in got) else None

    def _keep(self, page, okey: str, kinds, state: str) -> None:
        from fused_render.shell import browser_site_permissions as sp

        try:
            sp.set_state(self._profile_of(page.vid), okey, list(kinds), state)
        except Exception:  # noqa: BLE001 — still answered for this request
            logger.warning("browser: could not remember site permissions", exc_info=True)

    def _grant(self, page, origin: str, kinds, state: str, then=None) -> None:
        """Tell the profile's Chrome; ``then()`` once it has all of it."""
        cdp, left = page.chrome.cdp, [len(kinds)]
        if cdp is None:
            return

        def done(_result, error) -> None:
            if error:
                logger.warning("browser: Chrome did not take a permission: %s", error)
            left[0] -= 1
            if left[0] == 0 and then is not None:
                then()

        for k in kinds:
            (page.chrome.granted.add if state == "allow" else page.chrome.granted.discard)((bp.origin_key(origin), k))
            cdp.call("Browser.setPermission", {"origin": origin, "permission": {"name": k}, "setting": _SETTING[state]},
                     None, done)

    def _hint(self, page, okey: str, kinds) -> None:
        key = (self._profile_of(page.vid), okey)
        if key not in _HINTED:
            _HINTED.add(key)
            self._emit(bp.perm_hint_event(page.vid, bp.host_of(page.url), kinds))

    def site_opened(self, page) -> None:
        """A document of a site: what `permissions.query` tells it. Chrome
        keeps a "denied" of its own in the profile (it refuses by itself what
        reached it unasked), and a call page that reads it never asks."""
        origin = bp.origin_key(page.url)
        if not origin:
            return
        granted = page.chrome.granted
        for k in KINDS:
            state = "block" if self._said(page, origin, [k]) is False else "ask"
            if state == "block" or (origin, k) not in granted:
                self._grant(page, origin, [k], state)

    # ---- in use

    def _uses(self, page, where, now: dict) -> None:
        if any(now.values()):
            page.uses[where] = (now, time.monotonic())
        else:
            page.uses.pop(where, None)
        self.tell_uses(page)

    def in_use(self, page) -> dict:
        return {k: any(now[k] for now, _t in page.uses.values()) for k in KINDS}

    def tell_uses(self, page) -> None:
        now = self.in_use(page)
        if now != page.uses_told and not page.gone:
            page.uses_told = now
            self._emit(bp.capture_event(page.vid, now["camera"], now["microphone"]))
        if page.uses and not page.uses_watched:
            page.uses_watched = True
            self.host.loop.after(1.0, lambda: self._still(page))

    def _still(self, page) -> None:
        """A document that went without a word uses nothing any more."""
        page.uses_watched = False
        old = time.monotonic() - USE_S
        page.uses = {w: u for w, u in page.uses.items() if u[1] > old}
        self.tell_uses(page)

    # ---- the bar's control

    def _perm(self, msg: dict) -> None:
        """`BrowserViews._perm`: this site's answers, one changed, or all
        forgotten. A device a page already holds stays until it reloads."""
        from fused_render.shell import browser_site_permissions as sp

        vid = msg["id"]
        entry = self._views.get(vid)
        if entry is None:
            return
        page, profile = entry.handle, self._profile_of(vid)
        okey, use = bp.origin_key(page.url), self.in_use(page)
        if not okey:
            self._emit(bp.site_perms_event(vid, "", {}, use))
            return
        changed: list = []
        reload = False
        try:
            if msg["do"] == "set":
                sp.set_state(profile, okey, [msg["kind"]], msg["state"])
                changed = [msg["kind"]]
                reload = msg["state"] == "block" and use.get(msg["kind"], False)
            elif msg["do"] == "reset":
                changed = list(bp.SITE_PERMISSION_KINDS)
                reload = any(use.values())
                sp.reset_site(profile, okey)
            perms = sp.site(profile, okey)
        except Exception:  # noqa: BLE001 — unreadable: nothing kept
            logger.warning("browser: site permissions unreadable", exc_info=True)
            perms, changed = {}, []
        for k in changed:
            if k in KINDS:
                self._grant(page, okey, [k], perms.get(k, "ask"))
        if changed:
            _HINTED.discard((profile, okey))
        self._emit(bp.site_perms_event(vid, bp.host_of(page.url), perms, use, reload))
