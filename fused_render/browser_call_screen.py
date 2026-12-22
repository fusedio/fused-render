"""WHAT THE SHARED SCREEN SHOWS ON A CALL (SPEC §58 BT-28, D1798).

`browser_screen`'s detector notes a SETTLED change of the call's largest
video (the shared screen, or the main speaker) as "[screen changed]". This
module turns such a change, at most once, into ONE text line:

1. ONE picture of that video only (`browser_screen.capture_main_video`: the
   agent screenshot's blackout rules, cropped to the video, ≤1280 px JPEG),
   saved to `<home>/call-breakouts/<tab>/screens/<ts>.jpg` so a breakout of
   the call (its cwd is that tab folder) can Read it.
2. The app's own small VISION model (`fused.ai.vision`, the on-device model
   of `/api/ai/vision`, task "query") describes it compactly: its type
   (slide | code | dashboard | doc | demo | camera), title, key points and
   the visible numbers, names, dates, URLs and code identifiers.
3. A line "Screen: Slide 'Q3 revenue' — $4.2M, +18% QoQ" goes into the
   call's transcript and file (`browser_listen.screen_line`) and the last
   KEEP reads per tab stay in memory (`recent`, `latest`, `context_lines`).

PEOPLE ARE NEVER DESCRIBED: a camera view is just "camera view" (its
picture deleted at once, no line written); the prompt forbids people, and
`drop_people` removes any part of the answer that still speaks of a person
(face, clothes, expression, he/she…). No face matching, no identification,
no continuous video: one still per settled change.

FRUGAL: a read only for a settled change, at least MIN_GAP_S apart (a
change inside the gap is left `stale`, taken by `fresh_read` when a
question needs the screen, or at the next change), at most MAX_PER_CALL per
call and MAX_PER_HOUR per hour across calls; none while the page's adapter
says nobody presents, nor on a gallery of camera tiles.

PRIVACY: a picture is taken and sent to the model only while the tab's
Listen switch is on (`browser_listen.tab_listening`), "Look at what's
shared on calls" (`prefs.browser_call_screen_enabled`) and the call pills'
parents (`browser_live_pills.enabled`) are on — checked right before the
capture, right before the model call and before the line is kept. The
pictures are deleted when the tab's listening ends (the text lines stay)
and on `purge`; a leftover from a crash is swept at `ensure`.
"""
from __future__ import annotations

import glob
import logging
import os
import re
import threading
import time
from collections import deque

logger = logging.getLogger(__name__)

#: Reads at least this far apart, per tab.
MIN_GAP_S = 10.0
#: At most this many reads per call, and per hour across every call.
MAX_PER_CALL = 60
MAX_PER_HOUR = 120
#: Reads kept in memory per tab.
KEEP = 5
#: The model's answer and a line, at most.
MAX_LINE = 320
DESCRIBE_TIMEOUT_S = 40.0

KINDS = ("slide", "code", "dashboard", "doc", "demo", "camera")
CAMERA = "camera view"
SCREENS = "screens"

_CTRL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]")


def _clean(text, cap: int = MAX_LINE) -> str:
    return " ".join(_CTRL.sub(" ", str(text or "")).split())[:cap]


def enabled() -> bool:
    """This preference and the call pills' parents (Browser tabs, pills,
    Listen to calls, live pills)."""
    try:
        from fused_render import browser_live_pills
        from fused_render.shell import prefs

        return bool(prefs.browser_call_screen_enabled() and browser_live_pills.enabled())
    except Exception:  # noqa: BLE001 — unknown is off
        return False


def safe_vid(vid: str) -> str:
    """The tab's folder name (`browser_call_answers.safe_vid`'s rule)."""
    return "".join(c for c in str(vid) if c.isalnum() or c in "-_")[:40] or "tab"


def breakouts_home() -> str:
    from fused_render.shell import storage

    return os.path.join(storage.home_dir(), "call-breakouts")


# ---- the model's prompt and answer ----------------------------------------------------------

DESCRIBE_PROMPT = (
    "This is one still of the screen shared on a video call. Describe ONLY what is shown "
    "on it as content, in this exact format, each on its own line:\n"
    "TYPE: slide | code | dashboard | doc | demo | camera\n"
    "TITLE: the title or heading shown, or none\n"
    "POINTS: up to 4 key points, separated by ;\n"
    "DETAILS: the visible numbers, names written on it, dates, URLs, ticket or PR ids and code "
    "identifiers, separated by ;\n"
    "If it shows people or a camera picture, answer only TYPE: camera. Never describe a person, "
    "a face, clothing, an expression or a body, and never say who someone is. Copy text exactly; "
    "never guess.")

#: A part of the answer that speaks of a person: dropped (never kept, never sent on).
PERSON_RE = re.compile(
    r"\b(?:person|persons|people|someone|somebody|man|men|woman|women|boy|girl|guy|guys|lady|"
    r"gentleman|he|she|him|her|his|hers|himself|herself|they're|face|faces|facial|smil\w*|"
    r"frown\w*|laugh\w*|wearing|wears|wore|dressed|shirt|t-shirt|jacket|sweater|hoodie|glasses|"
    r"beard|hair|bald|headphones|headset|earbuds|expression|eyes|looking at the camera|webcam|"
    r"selfie|portrait|participant'?s? (?:video|camera)|skin|tattoo)\b", re.I)


def drop_people(text: str) -> str:
    """``text`` without any part that describes a person (split on ; , — . and
    new lines); "" when nothing else is left."""
    parts = re.split(r"\s*(?:;|\n|—|–| - |\.\s|,\s)\s*", str(text or ""))
    keep = [p.strip(" .") for p in parts if p.strip(" .") and not PERSON_RE.search(p)]
    return "; ".join(keep)


def _field(raw: str, name: str) -> str:
    m = re.search(r"^\s*%s\s*[:\-]\s*(.*)$" % name, raw, re.I | re.M)
    if not m:
        return ""
    v = _clean(m.group(1), 400).strip(" \"'")
    return "" if v.lower() in ("none", "n/a", "null", "-") else v


def parse_description(raw) -> tuple[str, str]:
    """``(kind, text)`` from the vision model's answer: kind one of KINDS
    ("doc" when it says none), text the compact line ("Slide 'Q3 revenue' —
    $4.2M; +18% QoQ"), people dropped. A camera view, or an answer that only
    spoke of people, is ("camera", "camera view")."""
    raw = str(raw or "")
    kind = _field(raw, "TYPE").lower().split()[0].strip(" .|,") if _field(raw, "TYPE") else ""
    if kind not in KINDS:
        kind = next((k for k in KINDS if re.search(r"\b%s\b" % k, kind)), "")
    if kind == "camera":
        return "camera", CAMERA
    title = drop_people(_field(raw, "TITLE"))
    points = drop_people(_field(raw, "POINTS"))
    details = drop_people(_field(raw, "DETAILS"))
    if not (title or points or details) and not kind:
        # Free text (a model that ignored the format): kept only without people.
        points = drop_people(_clean(raw, 400))
        if not points:
            return "camera", CAMERA
    kind = kind or "doc"
    head = kind.capitalize() + (" '%s'" % title[:80] if title else "")
    body = "; ".join(x for x in (points, details) if x)
    return kind, _clean(head + (" — " + body if body else ""), MAX_LINE)


# ---- what is worth a word to the person ---------------------------------------------------

_ERROR_RE = re.compile(r"\b(?:error|errors|failed|failing|failure|exception|traceback|broken|crash(?:ed)?|"
                       r"red build|build failed|tests? failed|500|404)\b", re.I)
_LINK_RE = re.compile(r"(https?://[^\s;,'\")]+|www\.[^\s;,'\")]+|\bPR ?#\d+\b|#\d{2,}\b|\b[A-Z][A-Z0-9]{1,9}-\d+\b)")
_TALK_LINK_RE = re.compile(r"\b(?:link|url|this pr|that pr|the pr|ticket|issue|this doc|the doc|that doc|"
                           r"repo|this page|on screen|the screen)\b", re.I)


def _tokens(names) -> list[str]:
    out = []
    for n in names or []:
        for w in str(n or "").split():
            w = w.strip(" ,.()").lower()
            if len(w) >= 3 and w not in out:
                out.append(w)
    return out


def _clip(s: str, n: int = 70) -> str:
    s = _clean(s, 400)
    return s if len(s) <= n else s[: n - 1].rstrip() + "…"


def actionable(read, names, work_titles, said: str = "") -> dict | None:
    """A read worth a word to the person, best first: a question addressed
    to them on screen; an error or failed build in their work area
    (`browser_call_triage.work_match`); their name shown; a link or an id
    (PR #12, ABC-123, a URL) that the call is talking about (``said``: the
    last lines heard). `{"text", "reason", "key"}` or None."""
    if not isinstance(read, dict) or read.get("kind") == "camera":
        return None
    text = _clean(read.get("text"), 600)
    if not text or text == CAMERA:
        return None
    from fused_render import browser_call_triage as tr

    low = text.lower()
    toks = _tokens(names)
    named = next((w for w in toks if re.search(r"\b%s\b" % re.escape(w), low)), None)
    parts = [p for p in re.split(r"\s*(?:;|—)\s*", text) if p]
    if named:
        q = next((p for p in parts if "?" in p and re.search(r"\b%s\b" % re.escape(named), p.lower())), None)
        if q:
            return {"text": "On screen, a question for you: %s — want me to look?" % _clip(q),
                    "reason": "question for you", "key": "q:" + q.lower()[:80]}
    if _ERROR_RE.search(text) and work_titles and tr.work_match(text, work_titles):
        area = next((t for t in work_titles if tr.work_match(text, [t])), work_titles[0])
        return {"text": "On screen: %s in %s — want me to check?" % (
                    _clip(next((p for p in parts if _ERROR_RE.search(p)), text), 60), _clip(area, 50)),
                "reason": "error in your work", "key": "e:" + low[:80]}
    if named:
        p = next((p for p in parts if re.search(r"\b%s\b" % re.escape(named), p.lower())), text)
        return {"text": "On screen, your name: %s — want me to look?" % _clip(p),
                "reason": "names you", "key": "n:" + p.lower()[:80]}
    said = _clean(said, 2000)
    if said:
        for m in _LINK_RE.finditer(text):
            ref = m.group(1).rstrip(".")
            if ref.lower() in said.lower() or _TALK_LINK_RE.search(said):
                return {"text": "On screen: %s — want me to open it?" % _clip(ref, 80),
                        "reason": "link being discussed", "key": "l:" + ref.lower()}
    return None


# ---- the job --------------------------------------------------------------------------------


def _default_capture(vid: str, path: str) -> dict | None:
    """One picture of view ``vid``'s main video into ``path`` (JPEG)."""
    from fused_render import browser_listen, browser_screen

    owner = browser_listen.owner_of(vid)
    if owner is None:
        return None
    got = browser_screen.capture_main_video(lambda m, p: owner.devtools(vid, m, p, timeout=5.0))
    if not got:
        return None
    data, w, h = got
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as fh:
        fh.write(data)
    return {"w": w, "h": h}


def _default_describe(path: str) -> str:
    """The app's own small vision model (`fused.ai.vision`, on this Mac)."""
    from fused_render.permission_risk import _fused_ai

    got = _fused_ai().vision(path, "query", prompt=DESCRIBE_PROMPT, timeout=DESCRIBE_TIMEOUT_S)
    return str((got or {}).get("text") or "")


def _default_gate(vid: str) -> bool:
    from fused_render import browser_listen

    return browser_listen.tab_listening(vid)


def _default_layout(vid: str) -> dict:
    from fused_render import browser_listen

    return browser_listen.layout(vid)


def _default_note(vid: str, text: str, t: float) -> bool:
    from fused_render import browser_listen

    return browser_listen.screen_line(vid, text, t)


def skip_reason(layout) -> str | None:
    """Why a change is not read, from the adapter's layout: "nobody
    presenting" (the site says so), "gallery" (camera tiles and no presenting
    signal); None: read it."""
    layout = layout if isinstance(layout, dict) else {}
    pres = layout.get("presenting")
    if pres is True:
        return None
    if pres is False:
        return "nobody presenting"
    tiles = layout.get("tiles")
    if isinstance(tiles, (int, float)) and not isinstance(tiles, bool) and tiles >= 2:
        return "gallery"
    return None


class Screen:
    """The per-process job. Outside effects are parameters (tests):
    ``capture(vid, path) -> dict|None`` writes one JPEG, ``describe(path) ->
    str`` the vision model, ``on()`` the preferences, ``gate(vid)`` the tab's
    Listen switch, ``layout(vid)``, ``note(vid, text, t)`` the transcript
    line, ``clock``, ``sleep``, ``spawn(fn)``, ``home()`` the breakouts' home."""

    def __init__(self, capture=None, describe=None, on=None, gate=None, layout=None, note=None,
                 clock=time.time, sleep=time.sleep, spawn=None, home=None, on_read=None):
        self.capture = capture or _default_capture
        self.describe = describe or _default_describe
        self.on = on or enabled
        self.gate = gate or _default_gate
        self.layout = layout or _default_layout
        self.note = note or _default_note
        self.clock, self.sleep = clock, sleep
        self.spawn = spawn or (lambda fn: threading.Thread(target=fn, name="call-screen", daemon=True).start())
        self.home = home or breakouts_home
        self.on_read = on_read or _offer
        self.lock = threading.Lock()
        self.tabs: dict[str, dict] = {}
        self.hour: deque = deque()

    # -- state per tab
    def _tab(self, vid: str) -> dict:
        st = self.tabs.get(vid)
        if st is None or st["ended"]:
            st = {"reads": deque(maxlen=KEEP), "count": 0, "last_at": 0.0, "changed_at": None,
                  "busy": None, "ended": False, "skipped": ""}
            self.tabs[vid] = st
        return st

    def allowed(self, vid: str) -> bool:
        try:
            return bool(self.on() and self.gate(vid))
        except Exception:  # noqa: BLE001 — unknown is no
            return False

    def screens_dir(self, vid: str) -> str:
        return os.path.join(self.home(), safe_vid(vid), SCREENS)

    # -- events
    def on_event(self, ev) -> None:
        """`browser_listen`'s events: a settled screen change asks for a read;
        listening ending deletes the pictures."""
        if not isinstance(ev, dict):
            return
        vid = str(ev.get("tab") or "")
        if not vid:
            return
        kind = ev.get("type")
        if kind == "state":
            if ev.get("state") == "off":
                self.stop(vid)
            else:
                with self.lock:
                    self._tab(vid)
            return
        if kind != "screen":
            return
        seg = ev.get("segment") if isinstance(ev.get("segment"), dict) else {}
        t = seg.get("t") if isinstance(seg.get("t"), (int, float)) else self.clock()
        layout = ev.get("layout") if isinstance(ev.get("layout"), dict) else self._layout(vid)
        why = skip_reason(layout)
        with self.lock:
            st = self._tab(vid)
            st["skipped"] = why or ""
            if why:
                return
            st["changed_at"] = float(t)
        if not self.allowed(vid):
            return
        self.spawn(lambda: self.read(vid, "change"))

    def _layout(self, vid: str) -> dict:
        try:
            return self.layout(vid) or {}
        except Exception:  # noqa: BLE001
            return {}

    # -- caps
    def _cap_left(self, st: dict, now: float, gap: bool = True) -> str | None:
        """Why no read may start now ("gap", "call", "hour"), else None."""
        while self.hour and now - self.hour[0] > 3600:
            self.hour.popleft()
        if st["count"] >= MAX_PER_CALL:
            return "call"
        if len(self.hour) >= MAX_PER_HOUR:
            return "hour"
        if gap and st["last_at"] and now - st["last_at"] < MIN_GAP_S:
            return "gap"
        return None

    # -- one read
    def read(self, vid: str, reason: str = "change") -> dict | None:
        """One read of view ``vid``'s main video now, within the caps; the
        read, or None (not allowed, capped, nothing to picture, a camera)."""
        if not self.allowed(vid):
            return None
        now = self.clock()
        with self.lock:
            st = self._tab(vid)
            if st["busy"] is not None or self._cap_left(st, now):
                return None
            st["busy"] = threading.Event()
            st["count"] += 1
            st["last_at"] = now
            self.hour.append(now)
        try:
            return self._read(vid, st, now)
        finally:
            with self.lock:
                done, st["busy"] = st["busy"], None
            done.set()

    def _read(self, vid: str, st: dict, now: float) -> dict | None:
        if not self.allowed(vid):
            return None
        path = os.path.join(self.screens_dir(vid), time.strftime("%Y%m%d-%H%M%S", time.localtime(now))
                            + "-%03d.jpg" % (int(now * 1000) % 1000))
        try:
            got = self.capture(vid, path)
        except Exception:  # noqa: BLE001 — a refused or failed picture: no read
            logger.info("call screen: no picture of tab %s", vid)
            got = None
        if not got or not os.path.exists(path):
            _remove(path)
            return None
        if not self.allowed(vid):
            _remove(path)
            return None
        try:
            raw = self.describe(path)
        except Exception:  # noqa: BLE001 — the model is off, loading or failed
            logger.info("call screen: the picture was not described")
            raw = ""
        kind, text = parse_description(raw) if raw else ("", "")
        if not text or not self.allowed(vid):
            _remove(path)
            return None
        image = path
        if kind == "camera":
            _remove(path)   # a camera picture shows people: never kept
            image = None
        read = {"t": now, "text": text, "kind": kind, "image": image}
        with self.lock:
            if st["ended"]:
                _remove(path)
                return None
            st["reads"].append(read)
            if st["changed_at"] is not None and st["changed_at"] <= now:
                st["changed_at"] = None
        if kind != "camera":
            try:
                self.note(vid, text, now)   # the line reads "Screen: <text>"
            except Exception:  # noqa: BLE001 — the line is a nicety, the read stays
                logger.debug("call screen: line not written", exc_info=True)
            try:
                self.on_read(vid, dict(read))   # something on screen for the person? (D1798)
            except Exception:  # noqa: BLE001
                logger.debug("call screen: offer failed", exc_info=True)
        return dict(read)

    # -- the API
    def recent(self, vid: str) -> list:
        with self.lock:
            st = self.tabs.get(vid)
            return [dict(r) for r in st["reads"]] if st else []

    def latest(self, vid: str) -> dict | None:
        got = self.recent(vid)
        return got[-1] if got else None

    def stale(self, vid: str) -> bool:
        """A change since the latest read (or none read yet after one)."""
        with self.lock:
            st = self.tabs.get(vid)
            return bool(st and st["changed_at"] is not None)

    def fresh_read(self, vid: str, timeout: float = 8.0) -> dict | None:
        """The screen as it is now, for a question about it: a read in flight
        is waited for; a missing or stale read is taken now (waiting out
        what is left of the gap, if it fits ``timeout``), within the caps;
        else the latest read (maybe None)."""
        if not self.allowed(vid):
            return None
        end = self.clock() + timeout
        with self.lock:
            st = self._tab(vid)
            busy = st["busy"]
        if busy is not None:
            busy.wait(max(0.0, end - self.clock()))
        with self.lock:
            fresh = st["reads"] and st["changed_at"] is None
            why = self._cap_left(st, self.clock())
            left = MIN_GAP_S - (self.clock() - st["last_at"]) if why == "gap" else 0.0
        if fresh:
            return self.latest(vid)
        if why in ("call", "hour"):
            return self.latest(vid)
        if why == "gap":
            if left > max(0.0, end - self.clock()):
                return self.latest(vid)
            self.sleep(left)
        if skip_reason(self._layout(vid)):
            return self.latest(vid)   # cameras only: nothing shared to read
        got = self.read(vid, "question")
        return got or self.latest(vid)

    def context_lines(self, vid: str) -> list[str]:
        """The compact lines for a prompt, oldest first: "[12:03] Screen: …"."""
        return ["[%s] Screen: %s" % (time.strftime("%H:%M", time.localtime(r["t"])), r["text"])
                for r in self.recent(vid) if r.get("kind") != "camera"]

    def stop(self, vid: str) -> None:
        """The tab's listening ended: its pictures are deleted, the text kept."""
        with self.lock:
            st = self.tabs.get(vid)
            if st is not None:
                st["ended"] = True
                st["changed_at"] = None
                for r in st["reads"]:
                    r["image"] = None
        _remove_dir(self.screens_dir(vid))

    def purge(self) -> None:
        """Everything: every tab's pictures and lines."""
        with self.lock:
            vids = list(self.tabs)
            self.tabs.clear()
        for vid in vids:
            _remove_dir(self.screens_dir(vid))

    def sweep(self) -> int:
        """Pictures left by an earlier run (a crash): deleted."""
        n = 0
        for f in glob.glob(os.path.join(self.home(), "*", SCREENS, "*.jpg")):
            n += _remove(f)
        return n


def _remove(path: str) -> int:
    try:
        os.remove(path)
        return 1
    except OSError:
        return 0


def _remove_dir(folder: str) -> None:
    for f in glob.glob(os.path.join(folder, "*.jpg")):
        _remove(f)
    try:
        os.rmdir(folder)
    except OSError:
        pass


def _offer(vid: str, read: dict) -> None:
    """A read that is clearly for the person becomes a block, under the
    same sensitivity as what is said (D1798): a question to them or an
    error in their work area raises one (asking first, nothing runs by
    itself); their name alone is a quiet mention; a link being discussed
    only on "Everything"."""
    from fused_render import browser_call_answers as ca
    from fused_render import browser_live_pills as lp

    job = ca.current()
    lpj = lp._JOB.get("job")
    if job is None:
        return
    said = " ".join(ln["text"] for ln in (lpj.lines_for(vid) if lpj is not None else [])[-6:])
    try:
        titles = lp.work_list()
    except Exception:  # noqa: BLE001
        titles = []
    got = actionable(read, getattr(lpj, "names", None) or lp._names(), titles, said)
    if got:
        job.offer_screen(vid, got)


# ---- the process's job ------------------------------------------------------------------------

_JOB: dict = {"job": None, "unsub": None}
_INSTALL_LOCK = threading.Lock()


def ensure() -> Screen:
    """Subscribe the process's job to `browser_listen` once (a tab's
    listening starting); pictures an earlier run left are swept then."""
    from fused_render import browser_listen

    with _INSTALL_LOCK:
        if _JOB["job"] is None:
            job = Screen()
            try:
                job.sweep()
            except Exception:  # noqa: BLE001
                logger.debug("call screen: sweep failed", exc_info=True)
            _JOB["job"] = job
            _JOB["unsub"] = browser_listen.subscribe(job.on_event)
        return _JOB["job"]


def current() -> Screen | None:
    return _JOB["job"]


def on_event(ev) -> None:
    job = _JOB["job"]
    if job is not None:
        job.on_event(ev)


def fresh_read(vid: str, timeout: float = 8.0) -> dict | None:
    job = _JOB["job"]
    return job.fresh_read(vid, timeout) if job is not None else None


def recent(vid: str) -> list:
    job = _JOB["job"]
    return job.recent(vid) if job is not None else []


def latest(vid: str) -> dict | None:
    job = _JOB["job"]
    return job.latest(vid) if job is not None else None


def stale(vid: str) -> bool:
    job = _JOB["job"]
    return bool(job is not None and job.stale(vid))


def context_lines(vid: str) -> list[str]:
    job = _JOB["job"]
    return job.context_lines(vid) if job is not None else []


def stop(vid: str) -> None:
    job = _JOB["job"]
    if job is not None:
        job.stop(vid)


def purge() -> None:
    job = _JOB["job"]
    if job is not None:
        job.purge()


def stop_if_disabled() -> bool:
    """A preference written off, or the listen watchdog: everything goes."""
    job = _JOB["job"]
    if job is None or job.on():
        return False
    job.purge()
    return True
