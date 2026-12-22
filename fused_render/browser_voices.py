"""Voice signatures for "Claude listens to a call" (D1790, SPEC BT-33).

A voice signature is a short vector that describes how someone sounds,
computed ON THIS MAC with numpy from the 16 kHz call audio: the mean and the
spread of liftered MFCCs over the voiced frames. No model, no download,
never audio on disk. Measured on six macOS voices (two texts each): the same
voice 0.94+ alike, two voices at most 0.85; every voice found its own.

Enrolment: while the page names who speaks (D1787) and a stretch of the call
has ONE speaker, that stretch is added to the person's buffer; every
`ENROL_S` seconds of voiced speech refresh their signature (weighted by the
seconds heard). Use: an "Others" line the page did not name is matched
against the known signatures (cosine similarity at least `MATCH`), else put
in a per-call cluster "Speaker 1", "Speaker 2"… (in memory).

PRIVACY: signatures are other people's biometric data.
  * Saving them across calls is its own preference,
    `browser_listen_voices_enabled`, off by default. Off: signatures live in
    the session's memory only and nothing is written or read.
  * On: `<profile>/calls/voices.json` keeps {name, vector, seconds, first,
    last, site} per voice — never audio — plus an `aliases` map the person
    may edit ("Speaker 1" -> a name). It goes with the profile's folder, with
    the profile's "Clear site data" (`forget_profile`) and with "Forget all
    voices" (`forget_all`).
"""
from __future__ import annotations

import json
import logging
import os
import threading
import time

logger = logging.getLogger(__name__)

RATE = 16000
#: Voiced seconds of one speaker that make (or refresh) a signature.
ENROL_S = 20.0
#: Voiced seconds a line needs before it is matched at all.
MIN_MATCH_S = 1.0
#: Cosine similarity for "this is that saved voice" / "the same in-call speaker".
MATCH = 0.90
CLUSTER = 0.88
#: Signature length (13 means + 13 spreads).
DIMS = 26
#: The most voices a profile keeps (oldest heard dropped).
MAX_VOICES = 200
FILE = "voices.json"
_LOCK = threading.Lock()


def enabled() -> bool:
    """`browser_listen_voices_enabled` (default off): signatures are saved
    and read across calls. Read each time."""
    try:
        from fused_render.shell import prefs

        return bool(prefs.browser_listen_voices_enabled())
    except Exception:  # noqa: BLE001 — unknown is off
        return False


# ---- the signature ------------------------------------------------------------------------

_MEL: dict = {}


def _mel_bank(n_fft: int = 512, n_mels: int = 26):
    import numpy as np

    key = (n_fft, n_mels)
    if key in _MEL:
        return _MEL[key]
    hz = lambda m: 700.0 * (10 ** (m / 2595.0) - 1)  # noqa: E731
    mel = lambda f: 2595.0 * np.log10(1 + f / 700.0)  # noqa: E731
    pts = hz(np.linspace(mel(60.0), mel(RATE / 2 - 200), n_mels + 2))
    bins = np.floor((n_fft + 1) * pts / RATE).astype(int)
    bank = np.zeros((n_mels, n_fft // 2 + 1))
    for i in range(1, n_mels + 1):
        a, b, c = bins[i - 1], bins[i], bins[i + 1]
        if b > a:
            bank[i - 1, a:b] = (np.arange(a, b) - a) / (b - a)
        if c > b:
            bank[i - 1, b:c] = (c - np.arange(b, c)) / (c - b)
    _MEL[key] = bank
    return bank


def mfcc(pcm: bytes):
    """13 MFCCs (c1..c13) per 25 ms frame (10 ms hop) of the VOICED frames of
    16 kHz mono 16-bit ``pcm``: an (n, 13) array (n may be 0)."""
    import numpy as np

    x = np.frombuffer(pcm[: len(pcm) - len(pcm) % 2], dtype="<i2").astype(np.float64) / 32768.0
    if len(x) < 400:
        return np.zeros((0, 13))
    x = np.append(x[0], x[1:] - 0.97 * x[:-1])
    n = 1 + (len(x) - 400) // 160
    idx = np.arange(400)[None, :] + 160 * np.arange(n)[:, None]
    frames = x[idx] * np.hamming(400)
    energy = np.sqrt((frames ** 2).mean(axis=1))
    # Voiced: above -45 dBFS and within 30 dB of the loudest frame.
    voiced = (energy > 0.0056) & (energy > energy.max() * 0.0316)
    frames = frames[voiced]
    if not len(frames):
        return np.zeros((0, 13))
    power = np.abs(np.fft.rfft(frames, 512)) ** 2 / 512
    logmel = np.log(power @ _mel_bank().T + 1e-10)
    k = np.arange(26)
    dct = np.cos(np.pi / 26 * (k[None, :] + 0.5) * np.arange(1, 14)[:, None])
    return logmel @ dct.T


def embed(pcm: bytes):
    """(signature, voiced seconds) of ``pcm``, or (None, seconds) when too
    little was voiced. The signature: the mean and (half-weighted) spread of
    the MFCCs, each coefficient weighted by its index (higher coefficients
    carry more of the speaker and less of the words)."""
    import numpy as np

    c = mfcc(pcm)
    secs = len(c) * 0.01
    if len(c) < MIN_MATCH_S * 100:
        return None, secs
    c = c * np.arange(1, 14)
    return np.concatenate([c.mean(axis=0), 0.5 * c.std(axis=0)]), secs


def cosine(a, b) -> float:
    import numpy as np

    a, b = np.asarray(a, dtype=float), np.asarray(b, dtype=float)
    if a.shape != b.shape:
        return 0.0
    na, nb = np.linalg.norm(a), np.linalg.norm(b)
    return float(a @ b / (na * nb)) if na and nb else 0.0


# ---- the file -----------------------------------------------------------------------------


def _clean_name(name) -> str:
    import re

    return re.sub(r"[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]", "", str(name or "")).strip()[:60]


def load(path: str) -> dict:
    """The file's voices and aliases; a missing or unreadable file is empty."""
    try:
        with open(path, encoding="utf-8") as fh:
            got = json.load(fh)
    except (OSError, ValueError):
        return {"v": 1, "voices": {}, "aliases": {}}
    voices = {}
    for name, row in (got.get("voices") or {}).items() if isinstance(got, dict) else []:
        name = _clean_name(name)
        if name and isinstance(row, dict) and isinstance(row.get("vector"), list) and len(row["vector"]) == DIMS:
            voices[name] = row
    aliases = {_clean_name(k): _clean_name(v) for k, v in (got.get("aliases") or {}).items()
               if isinstance(k, str) and isinstance(v, str) and _clean_name(k) and _clean_name(v)}
    return {"v": 1, "voices": voices, "aliases": aliases}


def save(path: str, data: dict) -> None:
    """Atomic write; the folder is made if needed."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(data, fh, indent=1)
    os.replace(tmp, path)


def forget_file(path: str) -> bool:
    with _LOCK:
        try:
            os.remove(path)
            return True
        except OSError:
            return False


def _profile_calls_dirs() -> list:
    from fused_render.shell import browser_profiles

    out = [os.path.join(browser_profiles.browser_dir(), "calls")]
    try:
        for row in browser_profiles.list_profiles(include_missing=True):
            if row.get("path"):
                out.append(os.path.join(row["path"], "calls"))
    except Exception:  # noqa: BLE001 — the default folder still goes
        logger.debug("voices: no profile list", exc_info=True)
    return out


def forget_all() -> int:
    """"Forget all voices": every profile's voices file goes. Returns how
    many were removed. Open sessions drop what they learnt too."""
    n = sum(1 for d in _profile_calls_dirs() if forget_file(os.path.join(d, FILE)))
    for fn in list(_FORGET_HOOKS):
        try:
            fn()
        except Exception:  # noqa: BLE001
            logger.debug("voices: a session did not forget", exc_info=True)
    return n


def forget_profile(folder: str) -> bool:
    """A profile's "Clear site data": its voices go too."""
    return forget_file(os.path.join(folder, "calls", FILE))


#: Sessions' "drop what you learnt" callbacks (forget_all).
_FORGET_HOOKS: list = []


# ---- one call's voices --------------------------------------------------------------------


class Voices:
    """The voices of one listening session. ``path`` = the profile's voices
    file; it is read and written only while the preference is on (checked
    at each use)."""

    def __init__(self, path: str | None, site: str = ""):
        self.path, self.site = path, site
        self._lock = threading.Lock()
        self._buf: dict = {}       # name -> [bytes, ...] waiting to be learnt
        self._buf_s: dict = {}     # name -> voiced seconds in the buffer
        self._learnt: dict = {}    # name -> {"vector", "seconds", "first", "last", "site"} (this call)
        self._clusters: list = []  # [(label, vector, seconds)]
        self._file = None
        _FORGET_HOOKS.append(self.forget)

    def close(self) -> None:
        if self.forget in _FORGET_HOOKS:
            _FORGET_HOOKS.remove(self.forget)

    def forget(self) -> None:
        with self._lock:
            self._buf.clear()
            self._buf_s.clear()
            self._learnt.clear()
            self._file = None

    def _saved(self) -> dict:
        if not self.path or not enabled():
            return {"voices": {}, "aliases": {}}
        if self._file is None:
            self._file = load(self.path)
        return self._file

    def known(self) -> int:
        """Voices this session can name: learnt in this call or saved."""
        with self._lock:
            return len(set(self._learnt) | set(self._saved()["voices"]))

    def enrol(self, name: str, pcm: bytes) -> bool:
        """A stretch of ONE named speaker. True when it refreshed their signature."""
        import numpy as np

        name = _clean_name(name)
        if not name or not pcm:
            return False
        secs = len(mfcc(pcm)) * 0.01
        if secs <= 0:
            return False
        with self._lock:
            self._buf.setdefault(name, []).append(pcm)
            self._buf_s[name] = self._buf_s.get(name, 0.0) + secs
            if self._buf_s[name] < ENROL_S:
                return False
            audio = b"".join(self._buf.pop(name))
            self._buf_s.pop(name, None)
        vec, heard = embed(audio)
        if vec is None:
            return False
        now = time.time()
        with self._lock:
            saved = self._saved()
            old = self._learnt.get(name) or saved["voices"].get(name)
            if old:
                w = float(old.get("seconds") or 0)
                vec = (np.asarray(old["vector"]) * w + vec * heard) / (w + heard)
                heard += w
            row = {"vector": [round(float(v), 5) for v in vec], "seconds": round(heard, 1),
                   "first": (old or {}).get("first") or now, "last": now, "site": self.site}
            self._learnt[name] = row
            if self.path and enabled():
                saved["voices"][name] = row
                if len(saved["voices"]) > MAX_VOICES:
                    for gone in sorted(saved["voices"], key=lambda n: saved["voices"][n].get("last") or 0)[
                            : len(saved["voices"]) - MAX_VOICES]:
                        saved["voices"].pop(gone, None)
                try:
                    save(self.path, saved)
                except OSError:
                    logger.info("voices: the voices file could not be written")
        return True

    def match(self, pcm: bytes, cluster: bool = True) -> tuple:
        """(name, score) for a line no page named: the nearest known voice at
        least MATCH alike, else (``cluster``) an in-call "Speaker N" (made
        when none is CLUSTER alike). (None, 0) when the line is too short to
        tell, or nothing matched and ``cluster`` is off."""
        vec, secs = embed(pcm)
        if vec is None:
            return None, 0.0
        with self._lock:
            saved = self._saved()
            known = dict(saved["voices"])
            known.update(self._learnt)
            best, score = None, 0.0
            for name, row in known.items():
                s = cosine(vec, row["vector"])
                if s > score:
                    best, score = name, s
            if best is not None and score >= MATCH:
                return best, score
            if not cluster:
                return None, 0.0
            label, cs, ci = None, 0.0, -1
            for i, (lab, cvec, _) in enumerate(self._clusters):
                s = cosine(vec, cvec)
                if s > cs:
                    label, cs, ci = lab, s, i
            if label is None or cs < CLUSTER:
                label = "Speaker %d" % (len(self._clusters) + 1)
                self._clusters.append((label, vec, secs))
                cs = 1.0
            else:
                lab, cvec, w = self._clusters[ci]
                self._clusters[ci] = (lab, (cvec * w + vec * secs) / (w + secs), w + secs)
            return saved["aliases"].get(label, label), cs
