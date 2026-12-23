"""Voice signatures for "Claude listens to a call" (SPEC BT-33, D1798).

A voice signature is a short vector of how someone sounds, computed ON THIS
MAC with numpy from the 16 kHz "Others" audio of a call: no model, no
download, never audio on disk. Per 25 ms frame (10 ms hop) of the VOICED
frames only (loud enough, within 30 dB of the stretch's loud frames, few
zero crossings: vowels, not hiss or clicks): 19 MFCCs (40 mel bands, c0 and
so loudness dropped) and their deltas. The signature is the pooled mean and
spread of the MFCCs and the spread of the deltas (57 numbers), compared by
cosine after a fixed lifter (higher coefficients weigh more: they carry more
of the voice and less of the words). Pooled statistics merge exactly, so a
signature is refreshed by adding speech, never by averaging guesses.

HOW WELL (measured offline on 21 macOS voices rendered with `say -o`, 3 s
lines against a 20 s signature; nothing committed, see D1798): clean, 77% of
lines named and none wrongly (two pairs there are one voice with two
accents, which never clear the margin); with noise at 15 dB and a crude
codec, 67% named, none wrongly; in-call "Speaker N" grouping 100% pure clean,
~80% with that noise. Synthetic voices are steadier than people: on a real
call (another microphone, a cold, laughter, crosstalk) expect fewer lines
named, and two similar voices (same accent and register) can be confused,
which is why a match needs a lead over the next voice and the page's word
always wins.

USE (browser_listen.Session):
  * a final "Others" line the page marks ONE person speaking throughout
    teaches that person's signature (`Voices.hear`); the first signature
    needs ENROL_S seconds of their voiced speech, each further REFRESH_S
    refreshes it. A line whose voice is surely someone else's (CONFLICT, a
    stricter bar than MATCH on purpose: between the two the page's word is
    trusted and the line teaches) teaches nothing: the page's name stays.
  * a line the page names no one for is named by the closest known voice
    ("Ada (by voice)", MATCH plus MARGIN over the next), else gets this
    call's "Speaker 1", "Speaker 2"… (CLUSTER), in memory only.

PRIVACY (other people's biometric data; SPEC BT-33 repeats these):
  * remembering across calls is its own preference,
    `browser_listen_voices_enabled`, OFF by default. Off: the file is never
    read or written; this call's signatures live in memory and go when the
    call ends.
  * on: `<Profile>/calls/voices.json` (0600) keeps per name {vector, seconds,
    first, last, site}: never audio. The person's own voice ("You", their
    name on the page) is never learnt.
  * a voice not heard for RETAIN_DAYS is dropped when the file is read.
  * "Forget all voices", per-name Forget, Clear browsing data and deleting
    the profile remove it. It is never shared, exported, synced, logged,
    put in a transcript or notes, or given to a model: only names leave
    this module (`listing`, the line's speaker), counts in logs.
"""
from __future__ import annotations

import json
import logging
import os
import re
import threading
import time

logger = logging.getLogger(__name__)

RATE = 16000
#: Voiced seconds of one named speaker before their first signature exists.
ENROL_S = 20.0
#: Each further this many voiced seconds refresh it.
REFRESH_S = 20.0
#: Voiced seconds a line needs before its voice is compared at all.
MIN_MATCH_S = 1.0
#: Cosine for "this is that known voice", and the lead it needs over the
#: next known voice; "the same unnamed speaker of this call"; "surely
#: someone else than the page says" (the page wins, nothing is learnt).
MATCH = 0.97
MARGIN = 0.005
CLUSTER = 0.97
CONFLICT = 0.975
#: The most "Speaker N" of one call.
MAX_CLUSTERS = 12
#: A saved voice not heard this long is dropped when the file is read.
RETAIN_DAYS = 180
#: The most voices a profile keeps (the longest unheard go first).
MAX_VOICES = 200
NC = 19
DIMS = 3 * NC
FILE = "voices.json"
CALLS_DIR = "calls"
BY_VOICE = " (by voice)"
#: Lines named by the page never teach these, nor the person's own name.
_NOT_A_VOICE = re.compile(r"^(you|me|someone|speaker \d+|call|others)$", re.I)
_CTRL = re.compile(r"[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]")
_LOCK = threading.RLock()
#: Bumped (under _LOCK) by every forget and by turning remembering off: a
#: call writes the file only while the generation it read it at still holds,
#: so an enrolment in flight never puts back what was just forgotten.
_GEN = 0


def _invalidate() -> None:
    global _GEN
    with _LOCK:
        _GEN += 1


def opted_out() -> None:
    """"Remember voices across calls" went off: waits for a write in flight,
    and no call writes again on what it had read before (D1798)."""
    _invalidate()


def enabled() -> bool:
    """`browser_listen_voices_enabled` (default off), under Browser (D1803:
    Browser off, never read or written). Read at each use."""
    try:
        from fused_render.shell import prefs

        return bool(prefs.browser_enabled() and prefs.browser_listen_voices_enabled())
    except Exception:  # noqa: BLE001 — unknown is off
        return False


def _parked() -> bool:
    """Remembering was left on and only "Assisted calls and suggested actions" being off
    holds it (D1815)."""
    try:
        from fused_render.shell import prefs

        return bool(prefs.browser_enabled() and not prefs.browser_assist_enabled()
                    and prefs.read_prefs().get("browser_listen_voices_enabled") is True)
    except Exception:  # noqa: BLE001 — unknown is off
        return False


def stored() -> bool:
    """Whether any profile holds a voices file; nothing in it is read."""
    try:
        from fused_render.shell import browser_profiles

        return any(os.path.isfile(voices_path(row["path"]))
                   for row in browser_profiles._live_rows() if row.get("path"))
    except Exception:  # noqa: BLE001 — a preferences read never fails on it
        logger.debug("voices: no profile list", exc_info=True)
        return False


# ---- the signature ------------------------------------------------------------------------

_MEL: dict = {}


def _mel_bank(n_fft: int = 512, n_mels: int = 40):
    import numpy as np

    key = (n_fft, n_mels)
    if key not in _MEL:
        hz = lambda m: 700.0 * (10 ** (m / 2595.0) - 1)  # noqa: E731
        mel = lambda f: 2595.0 * np.log10(1 + f / 700.0)  # noqa: E731
        pts = hz(np.linspace(mel(60.0), mel(7600.0), n_mels + 2))
        freqs = np.arange(n_fft // 2 + 1) * RATE / n_fft
        bank = np.zeros((n_mels, n_fft // 2 + 1))
        for i in range(n_mels):
            a, b, c = pts[i], pts[i + 1], pts[i + 2]
            bank[i] = np.maximum(0.0, np.minimum((freqs - a) / (b - a), (c - freqs) / (c - b)))
        _MEL[key] = bank
    return _MEL[key]


def frames(pcm: bytes):
    """(n, 2*NC) MFCCs c1..c19 and their deltas for the VOICED frames of 16 kHz
    mono 16-bit ``pcm`` (n may be 0)."""
    import numpy as np

    x = np.frombuffer(pcm[: len(pcm) - len(pcm) % 2], dtype="<i2").astype(np.float64) / 32768.0
    if len(x) < 400:
        return np.zeros((0, 2 * NC))
    n = 1 + (len(x) - 400) // 160
    idx = np.arange(400)[None, :] + 160 * np.arange(n)[:, None]
    raw = x[idx]
    raw = raw - raw.mean(axis=1, keepdims=True)
    energy = np.sqrt((raw ** 2).mean(axis=1))
    crossings = np.abs(np.diff(np.signbit(raw).astype(np.int8), axis=1)).sum(axis=1) / 400.0
    loud = np.percentile(energy, 95)
    # Voiced: above -50 dBFS, within 30 dB of the stretch's loud frames, and
    # few zero crossings (a vowel, not hiss or a click).
    voiced = (energy > 0.003) & (energy > loud * 0.0316) & (crossings < 0.3)
    if not voiced.any():
        return np.zeros((0, 2 * NC))
    pre = np.append(x[0], x[1:] - 0.97 * x[:-1])
    power = np.abs(np.fft.rfft(pre[idx] * np.hamming(400), 512)) ** 2
    logmel = np.log(power @ _mel_bank().T + 1e-8)
    k = np.arange(40)
    dct = np.cos(np.pi / 40 * (k[None, :] + 0.5) * np.arange(1, NC + 1)[:, None]) * np.sqrt(2.0 / 40)
    c = logmel @ dct.T
    p = np.pad(c, ((2, 2), (0, 0)), mode="edge")
    d = (-2 * p[:-4] - p[1:-3] + p[3:-1] + 2 * p[4:]) / 10.0
    return np.concatenate([c, d], axis=1)[voiced]


class Stats:
    """Pooled frame statistics: what a signature is made of, and merged by."""

    __slots__ = ("n", "s", "ss")

    def __init__(self, n: int = 0, s=None, ss=None):
        import numpy as np

        self.n = int(n)
        self.s = np.zeros(2 * NC) if s is None else s
        self.ss = np.zeros(2 * NC) if ss is None else ss

    @classmethod
    def of(cls, pcm: bytes) -> "Stats":
        f = frames(pcm)
        return cls(len(f), f.sum(axis=0), (f ** 2).sum(axis=0))

    @classmethod
    def from_row(cls, vector, seconds) -> "Stats":
        """Back from a saved {vector, seconds} (the deltas' mean is ~0)."""
        import numpy as np

        v = np.asarray(vector, dtype=float)
        n = max(1, int(round(float(seconds) * 100)))
        mean = np.concatenate([v[:NC], np.zeros(NC)])
        std = v[NC:]
        return cls(n, mean * n, (std ** 2 + mean ** 2) * n)

    @property
    def seconds(self) -> float:
        return self.n / 100.0

    def add(self, other: "Stats") -> "Stats":
        return Stats(self.n + other.n, self.s + other.s, self.ss + other.ss)

    def vector(self):
        """The signature: MFCC mean (19), MFCC spread (19), delta spread (19)."""
        import numpy as np

        n = max(self.n, 1)
        mean = self.s / n
        std = np.sqrt(np.maximum(self.ss / n - mean ** 2, 0.0))
        return np.concatenate([mean[:NC], std[:NC], std[NC:]])


def _lifted(v):
    import numpy as np

    k = np.arange(1, NC + 1, dtype=float)
    return np.asarray(v, dtype=float) * np.concatenate([k, 2 * k, 2 * k])


def similarity(a, b) -> float:
    """Cosine of two signatures after the lifter; 0 for junk."""
    import numpy as np

    a, b = np.asarray(a, dtype=float), np.asarray(b, dtype=float)
    if a.shape != (DIMS,) or b.shape != (DIMS,):
        return 0.0
    a, b = _lifted(a), _lifted(b)
    na, nb = np.linalg.norm(a), np.linalg.norm(b)
    return float(a @ b / (na * nb)) if na and nb else 0.0


def embed(pcm: bytes) -> tuple:
    """(signature, voiced seconds); the signature is None when less than
    MIN_MATCH_S was voiced."""
    st = Stats.of(pcm)
    return (st.vector() if st.seconds >= MIN_MATCH_S else None), st.seconds


# ---- the file -----------------------------------------------------------------------------


def clean_name(name) -> str:
    return _CTRL.sub("", str(name or "")).strip()[:60]


def _names_voices(p: str) -> bool:
    p = os.path.normpath(p)
    return (os.path.basename(p).casefold() in (FILE, FILE + ".tmp")
            and os.path.basename(os.path.dirname(p)).casefold() == CALLS_DIR)


def is_voices_file(path) -> bool:
    """Whether ``path`` is a profile's voices file (`<…>/calls/voices.json`,
    or the `.tmp` a save left), by its name or by what it resolves to (a
    link to it, or a path through a linked `calls` folder): the share,
    export, copy and zip paths never carry it."""
    if not isinstance(path, str) or not path:
        return False
    if _names_voices(path):
        return True
    try:
        # Resolve only what could alias it (cheap for big trees): a link, or
        # a voices.json under some other folder name (a linked `calls`).
        if (os.path.basename(path).casefold() not in (FILE, FILE + ".tmp")
                and not os.path.islink(path)):
            return False
        return _names_voices(os.path.realpath(path))
    except (OSError, ValueError):
        return False


def voices_path(profile_folder: str) -> str:
    return os.path.join(profile_folder, CALLS_DIR, FILE)


def _empty() -> dict:
    return {"v": 2, "voices": {}}


def load(path: str, now: float | None = None) -> dict:
    """The file's voices; missing or unreadable is empty; junk rows and
    voices not heard for RETAIN_DAYS are dropped (and the file rewritten)."""
    try:
        with open(path, encoding="utf-8") as fh:
            got = json.load(fh)
    except (OSError, ValueError):
        return _empty()
    now = time.time() if now is None else now
    cutoff = now - RETAIN_DAYS * 86400
    voices, dropped = {}, False
    rows = got.get("voices") if isinstance(got, dict) and got.get("v") == 2 else None
    for name, row in (rows or {}).items() if isinstance(rows, dict) else []:
        name = clean_name(name)
        ok = (name and isinstance(row, dict) and isinstance(row.get("vector"), list)
              and len(row["vector"]) == DIMS and all(isinstance(x, (int, float)) for x in row["vector"])
              and isinstance(row.get("seconds"), (int, float)) and row["seconds"] > 0
              and isinstance(row.get("last"), (int, float)))
        if not ok or row["last"] < cutoff:
            dropped = True
            continue
        voices[name] = {"vector": row["vector"], "seconds": row["seconds"],
                        "first": row.get("first") if isinstance(row.get("first"), (int, float)) else row["last"],
                        "last": row["last"], "site": clean_name(row.get("site"))}
    data = {"v": 2, "voices": voices}
    if dropped or rows is None:
        try:
            if voices:
                save(path, data)
            else:
                forget_file(path)
        except OSError:
            logger.info("voices: the voices file could not be tidied")
    return data


def save(path: str, data: dict) -> None:
    """Atomic, readable by this user only; the folder is made if needed."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh)
        os.replace(tmp, path)
    except BaseException:
        # A half-written copy of the signatures is never left behind.
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise


def forget_file(path: str) -> bool:
    """The voices file (and any `.tmp` a save left) go. True when the file
    was there; raises OSError when either is there and cannot be removed:
    a forget is never reported done while signatures stay on disk."""
    with _LOCK:
        gone, failed = False, None
        for p in (path, path + ".tmp"):
            try:
                os.remove(p)
                gone = gone or p == path
            except FileNotFoundError:
                pass
            except OSError as e:
                failed = failed or e
        if failed is not None:
            raise failed
        return gone


def _profiles() -> list:
    """[(id, name, folder)] of every profile the app knows."""
    from fused_render.shell import browser_profiles

    out = []
    try:
        for row in browser_profiles.list_profiles(include_missing=True):
            if row.get("path"):
                out.append((row.get("id"), row.get("name"), row["path"]))
    except Exception:  # noqa: BLE001
        logger.debug("voices: no profile list", exc_info=True)
    return out


def listing() -> list:
    """Settings' list: [{profile, profile_name, name, last, site}] — names and
    times only, never a vector. Empty while the preference is off (nothing
    is read); parked by "Assisted calls and suggested actions" with it still on, the names
    are listed so each can be forgotten (D1815)."""
    if not enabled() and not _parked():
        return []
    out = []
    for pid, pname, folder in _profiles():
        path = voices_path(folder)
        if not os.path.isfile(path):
            continue
        with _LOCK:
            data = load(path)
        for name, row in data["voices"].items():
            out.append({"profile": pid, "profile_name": pname, "name": name,
                        "last": row["last"], "site": row.get("site") or ""})
    return sorted(out, key=lambda r: -r["last"])


#: Open calls' "drop it from memory too" callbacks: fn(name or None).
_HOOKS: list = []


def _tell_sessions(name: str | None) -> None:
    for fn in list(_HOOKS):
        try:
            fn(name)
        except Exception:  # noqa: BLE001
            logger.debug("voices: an open call did not forget", exc_info=True)


def forget_all() -> int:
    """"Forget all voices": every profile's file goes at once (whatever the
    preference), and open calls drop what they learnt. How many files."""
    n, failed = 0, 0
    with _LOCK:
        _invalidate()
        for _, _, folder in _profiles():
            try:
                n += forget_file(voices_path(folder))
            except OSError:
                failed += 1
    _tell_sessions(None)
    logger.info("voices: forgot every voice (%d files, %d not removed)", n, failed)
    if failed:
        raise OSError("%d voices file(s) could not be removed" % failed)
    return n


def forget(profile_id: str, name: str) -> bool:
    """One person's signature in one profile goes; open calls drop it too."""
    name = clean_name(name)
    if not name:
        return False
    gone = False
    try:
        for pid, _, folder in _profiles():
            if pid != profile_id:
                continue
            path = voices_path(folder)
            with _LOCK:
                _invalidate()
                if not os.path.isfile(path):
                    continue
                try:
                    with open(path, encoding="utf-8") as fh:
                        data = json.load(fh)
                except (OSError, ValueError):
                    continue
                rows = data.get("voices") if isinstance(data, dict) else None
                if isinstance(rows, dict) and name in rows:
                    rows.pop(name)
                    if rows:
                        save(path, data)
                    else:
                        forget_file(path)
                    gone = True
    finally:
        _tell_sessions(name)
    return gone


def forget_profile(folder: str) -> bool:
    """A profile's Clear browsing data, or its deletion: its voices go."""
    try:
        with _LOCK:
            _invalidate()
            return forget_file(voices_path(folder))
    finally:
        _tell_sessions(None)


# ---- one call's voices --------------------------------------------------------------------


class Voices:
    """The voices of one listening session. ``path`` is the profile's voices
    file (None: memory only); it is read and written only while the
    preference is on, checked at each use. ``me`` gives the person's own
    name on the page: never learnt."""

    def __init__(self, path: str | None, site: str = "", me=None):
        self.path, self.site = path, site
        self._me = me or (lambda: "")
        self._lock = threading.Lock()
        self._pending: dict = {}   # name -> Stats waiting to be learnt
        self._learnt: dict = {}    # name -> Stats (this call, saved or not)
        self._meta: dict = {}      # name -> {"first", "site"} from the file
        self._clusters: list = []  # [[label, Stats]]
        self._file = None          # the saved voices, read once while on
        self._gen = None           # _GEN when _file was read
        self._closed = False
        _HOOKS.append(self.forget)

    def close(self) -> None:
        """The call ended: everything in memory goes, and stays gone."""
        try:
            _HOOKS.remove(self.forget)
        except ValueError:
            pass
        with self._lock:
            self._closed = True
            for d in (self._pending, self._learnt, self._meta):
                d.clear()
            self._clusters.clear()
            self._file = None

    def forget(self, name: str | None) -> None:
        with self._lock:
            for d in (self._pending, self._learnt, self._meta):
                if name is None:
                    d.clear()
                else:
                    d.pop(name, None)
            self._file = None

    # -- the file, only while the preference is on
    def _saved(self) -> dict:
        if not self.path or self._closed or not enabled():
            return {}
        if self._file is None:
            with _LOCK:
                self._file = load(self.path)["voices"]
                self._gen = _GEN
        return self._file

    def _known(self) -> dict:
        """name -> signature: saved ones, then this call's (fresher)."""
        known = {n: r["vector"] for n, r in self._saved().items()}
        known.update({n: st.vector() for n, st in self._learnt.items()})
        return known

    def known(self) -> int:
        with self._lock:
            return len(self._known())

    def _mine(self, name: str) -> bool:
        me = clean_name(self._me())
        return bool(_NOT_A_VOICE.match(name) or name.endswith(BY_VOICE)
                    or (me and name.casefold() == me.casefold()))

    def hear(self, name: str, pcm: bytes) -> str:
        """A final line the page marks ONE person speaking throughout:
        "learnt" (their signature made or refreshed), "heard" (kept for
        later), "conflict" (the voice is surely someone else's: nothing
        learnt), or "skipped" (too little voice, or not someone to learn)."""
        name = clean_name(name)
        if not name or not pcm or self._mine(name):
            return "skipped"
        st = Stats.of(pcm)
        if st.seconds < MIN_MATCH_S:
            return "skipped"
        vec = st.vector()
        with self._lock:
            if self._closed:
                return "skipped"
            known = self._known()
            own = similarity(vec, known[name]) if name in known else None
            other = max((similarity(vec, v) for n, v in known.items() if n != name), default=0.0)
            if other >= CONFLICT and (own is None or other - own >= MARGIN):
                return "conflict"
            pend = self._pending.get(name, Stats()).add(st)
            had = self._learnt.get(name)
            if had is None and name in self._saved():
                row = self._saved()[name]
                had = Stats.from_row(row["vector"], row["seconds"])
                self._meta[name] = {"first": row["first"]}
            need = REFRESH_S if had is not None else ENROL_S
            if pend.seconds < need:
                self._pending[name] = pend
                return "heard"
            self._pending.pop(name, None)
            self._learnt[name] = pend if had is None else had.add(pend)
            self._store(name)
        return "learnt"

    def _store(self, name: str) -> None:
        """Into the file, only while the preference is on (lock held). Under
        the storage lock: refused when remembering went off or anything was
        forgotten since this call read the file (its copy may hold what was
        forgotten; it re-reads next time), and merged into the file as it is
        now, so another call's voices are kept."""
        if not self.path or self._closed:
            return
        with _LOCK:
            if not enabled() or self._gen is None or self._gen != _GEN:
                self._file = None
                return
            saved = load(self.path)["voices"]
            now = time.time()
            st = self._learnt[name]
            saved[name] = {"vector": [round(float(x), 5) for x in st.vector()], "seconds": round(st.seconds, 1),
                           "first": (self._meta.get(name) or {}).get("first") or (saved.get(name) or {}).get("first") or now,
                           "last": now, "site": self.site}
            if len(saved) > MAX_VOICES:
                for gone in sorted(saved, key=lambda n: saved[n]["last"])[: len(saved) - MAX_VOICES]:
                    saved.pop(gone, None)
            try:
                save(self.path, {"v": 2, "voices": saved})
            except OSError:
                logger.info("voices: the voices file could not be written")
                return
            self._file = saved

    def name_for(self, pcm: bytes) -> tuple:
        """For a line the page named no one for: (name, "voice") for the
        closest known voice (MATCH, MARGIN over the next), else (label,
        "cluster") for this call's "Speaker N", else (None, None)."""
        st = Stats.of(pcm)
        if st.seconds < MIN_MATCH_S:
            return None, None
        vec = st.vector()
        with self._lock:
            if self._closed:
                return None, None
            scores = sorted(((similarity(vec, v), n) for n, v in self._known().items()), reverse=True)
            if scores and scores[0][0] >= MATCH and (len(scores) == 1 or scores[0][0] - scores[1][0] >= MARGIN):
                return scores[0][1], "voice"
            best, at = 0.0, -1
            for i, (_, cst) in enumerate(self._clusters):
                s = similarity(vec, cst.vector())
                if s > best:
                    best, at = s, i
            if at >= 0 and best >= CLUSTER:
                self._clusters[at][1] = self._clusters[at][1].add(st)
                return self._clusters[at][0], "cluster"
            if len(self._clusters) >= MAX_CLUSTERS:
                return None, None
            label = "Speaker %d" % (len(self._clusters) + 1)
            self._clusters.append([label, st])
            return label, "cluster"
