"""Claude listens to a browser tab's call (SPEC §58 BT-26, D1781).

One switch per browser tab, "Listen", off by default. While it is on, what
the tab plays (the other people on a call: "Others") and the person's
microphone ("You") are transcribed ON THIS MAC, and the chat reads the text
with `browser_transcript` without a card per call. Turning it on from the
chat (`browser_listen`) always asks on the approval card; the person can
flip it in the tab's bar at any time. Claude only listens and shows things:
nothing here speaks into the call or posts in it.

PRIVACY (hard rules; SPEC BT-26 repeats them):
  * audio never leaves the Mac, is never written to disk raw, never logged;
    it lives in memory only on its way to the recogniser;
  * transcript text reaches the model only through `transcript()` (the
    `browser_transcript` tool) while that tab's switch is on;
  * the switch is per tab, held in memory: it never persists across
    restarts, and goes off when the tab closes, leaves the site it was turned
    on for, or the person turns it off;
  * nothing records while the `browser_listen_enabled` preference (or
    Browser tabs) is off: either going off ends every tab's listening at
    once (`stop_if_disabled`, called by the preference write and by a
    watchdog that re-reads the preferences every second), the recogniser
    killed rather than finalized, and the transcript refused.
The person owns the transcript: final lines are appended to
`<workspace>/browser/<Profile>/calls/<date>-<site>.md`.

THE PIECES:
  * Tab audio (`TabSource`): the engine's own audio callback (CEF's
    CefAudioHandler) MUTES the page's playback while it captures (measured
    on CEF 139, D1781), so it cannot be used during a call. Instead a script
    in the page's MAIN world (`HOOK_JS`, D1786) taps every remote WebRTC
    audio track — however the page plays it — plus what its media elements
    play, through clones, AND what the page wires to its AudioContexts'
    outputs (a call that decodes its own sound, as Meet does, leaves its
    tracks silent), each brought down to 16 kHz mono in a short in-memory
    queue; per pull the tracks are used while they carry sound, else the
    page's output, never both. This module pulls over DevTools a few times
    a second. Playback is untouched. The script is registered at document
    start of every tab while listening is offered (`prime`): a dormant
    registry of the page's peer connections, so a call set up before Listen
    is still heard. (An isolated world, the first design, could not see a
    call played by an element outside the page, in a closed shadow root or
    in a frame, nor the peer connections: on a real Meet it heard nothing.)
  * Microphone (`MicSource`): AVAudioEngine in this process; macOS's own
    microphone permission (the app already asks it for pages, D1750). For a
    Chrome-backed tab the person's own browser captures it instead, and asks
    (`browser_chrome_claude.ShellMic`, D1813).
  * Recogniser (`recognizer`): Apple's on-device SpeechAnalyzer through the
    app's `fused-apple-ai listen` helper (`AppleRecognizer`; stdin = PCM,
    stdout = text) where it can run, else a small streaming model on the CPU
    (`browser_listen_local.LocalRecognizer`, D1811): older and Intel Macs,
    Linux, Windows.
  Each is a factory in `FACTORIES`, so tests swap in stubs.

The panel's live view gets both channels' levels and the last lines
(`Session.live`, a `listen-live` event 4 times a second, D1786). Later steps
hang off `subscribe` (live segments: the call's suggestion pills,
`browser_live_pills`, D1782) and `tell_others_on_call` (the notice to the
others on the call: NOT BUILT).

VOICE SIGNATURES (D1798, SPEC BT-33, `browser_voices`): the "Others" audio
the recogniser got is kept RING_S in memory by its place in the
recogniser's clock, so a final line's own audio is at hand: a line the page
marks one person speaking throughout teaches that person's signature, a
line it names no one for is named by voice ("Ada (by voice)") or gets this
call's "Speaker N". Remembering across calls is its own preference, off by
default; the person's microphone is never used for it.

THE SHARED SCREEN CHANGING (D1783, `browser_screen`): apart from the audio
hook, a small script in an isolated world of the page (the page cannot see
it) samples the largest playing <video> (the shared screen or the main
speaker) every SAMPLE_S into a 32x18 grayscale canvas that never enters the
page; `TabSource` pulls the 576 bytes with the audio. `ScreenWatch` decides:
a big change that then settles (a slide change) is one "[screen changed
HH:MM:SS]" line in the transcript, which the chat reads with
`browser_transcript` and can follow with `browser_screenshot`. No picture is
ever sent to the model by this. A video whose frames are cross-origin
(tainted) is skipped after one try, with one log line. Nothing runs while
listening is off.
"""
from __future__ import annotations

import base64
import difflib
import json
import logging
import os
import re
import subprocess
import sys
import threading
import time
from collections import deque

logger = logging.getLogger(__name__)

PREF = "browser_listen_enabled"
#: The live PCM format between the sources and the recogniser.
RATE = 16000
#: How often the tab's queue is pulled.
PULL_S = 0.25
#: The most sound one pull may bring, as base64 of 16-bit PCM: 25 s (the page's
#: queue keeps about 20). More is no queue of ours: dropped.
MAX_PULL = 25 * RATE * 2 * 4 // 3 + 4
#: Final segments kept in memory per tab (the file keeps them all).
MAX_SEGMENTS = 2000
#: What one `browser_transcript` answer carries at most.
MAX_ANSWER_CHARS = 12000
#: A "You" line this close (seconds) to an "Others" line with nearly the same
#: words is the speakers heard by the microphone, not the person: dropped.
ECHO_WINDOW_S = 4.0
ECHO_RATIO = 0.8
#: Captions (D1787): audio "Others" words this recent make captions name the
#: speaker only; a caption's speaker this recent names the audio's line; the
#: live view says "Using the call's captions" this long after the last one.
CAPTIONS_YIELD_S = 20.0
#: "Others" audio kept in memory for voice signatures (D1798), seconds.
RING_S = 60.0
SPEAKER_S = 6.0
CAPTIONS_USED_S = 30.0
WHO_TAB, WHO_MIC = "Others", "You"
#: A call's own events (someone joined or left), D1787.
WHO_CALL = "Call"
#: An "Others" line on a site whose page names speakers, when it named none.
SOMEONE = "Someone"

OFF, STARTING, LISTENING, ERROR = "off", "starting", "listening", "error"

OFF_NOTE = ("Listening is off for this tab. Ask the person to turn on Listen in the "
            "tab's bar, or call browser_listen with on: true (they approve it).")
#: The tab in front is being listened to, but another chat drives it (D1814).
OTHER_CHATS_CALL = ("The tab in front is being listened to, but it is another chat's tab: if the person means "
                    "that call, call browser_use_tab with which: on_screen, then read the transcript again.")
NOT_ENABLED = "Claude on calls is off (Settings → Experimental flags → Claude on calls)."
NO_TAB = "No browser tab to listen to: open the call in a browser tab first."
NO_PAGE = "The browser tab shows no page to listen to."

_CTRL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]")


def enabled() -> bool:
    """The preference (`browser_listen_enabled`, default off) with Browser
    tabs on. Read each time; switching either off ends every session
    (`stop_if_disabled`)."""
    try:
        from fused_render.shell import prefs

        return bool(prefs.browser_tabs_enabled() and prefs.browser_listen_enabled())
    except Exception:  # noqa: BLE001 — unknown is off
        return False


def _clean(text) -> str:
    return _CTRL.sub("", str(text or "")).strip()[:2000]


#: CONTROL LABELS ARE NEVER NAMES (D1793): a call page's buttons, tooltips and
#: icon ligatures sit beside the names, and a transcript line once showed its
#: speaker as "Mute". One pattern, used here AND in the page scripts (it is
#: injected as %CTRL%), matched whole, case-insensitive, after a trailing
#: "(You)" is stripped. Snake_case words are Material icon ligatures.
CONTROL_LABEL = (
    r"(?:un)?mute(?: (?:microphone|mic|camera|everyone|all))?|you|presentation|presenting|present now|"
    r"(?:un)?pin(?: (?:to|from) screen)?|pin|more (?:options|actions)|remove(?: .{1,30})?|(?:raise|lower) hand|"
    r"captions?|reactions?|chat|people|activities|host controls|leave call|backgrounds? and effects|"
    r"turn (?:on|off) (?:the )?(?:microphone|mic|camera|captions)|"
    r"mic|keep|videocam|push_pin|more_vert|"
    r"[a-z]+(?:_[a-z]+)+|"
    r"(?:default|built-in|macbook|airpods|imac)\b.*|(?:[\w-]+ ){0,3}(?:microphone|camera|webcam|speakers?)"
)
_CONTROL_RE = re.compile(r"^(?:%s)(?: ?\(.*\))?$" % CONTROL_LABEL, re.I)
_YOU_TAIL = re.compile(r"\s*\((?:you|du|vous|tú|tu|você)\)\s*$", re.I)


def is_control_label(name) -> bool:
    """True for a page's control label (a button, tooltip, icon ligature,
    device name) that is not a person's name (D1793)."""
    n = _YOU_TAIL.sub("", str(name or "")).strip()
    return not n or bool(_CONTROL_RE.match(n)) or (len(n) > 60)


def clean_speaker_name(name) -> str:
    """A page-supplied name made safe: "" for a control label (D1793)."""
    n = _clean(name)[:60]
    return "" if is_control_label(n) else n


def tell_others_on_call(session: "Session") -> None:
    """WHERE A NOTICE TO THE OTHERS ON THE CALL WOULD GO (owner's call, not
    built, D1781): called once when listening starts. Today it does nothing;
    Claude never posts in a call's chat or speaks into it."""
    return None


# ---- the in-page capture ---------------------------------------------------------------

#: The capture's name on the page's window: random per app run, not
#: enumerable, so a page does not stumble on it (D1786).
NAME = "__fr" + os.urandom(6).hex()

#: THE CALL'S OWN CAPTIONS, per site (D1787): when the site's live captions
#: are on, the capture reads them, so a call whose audio cannot be tapped is
#: still transcribed. One adapter per site: `region` = CSS selectors (ARIA
#: roles and labels, never obfuscated class names) for the live captions
#: region, tried in order; `you` = the speaker names the site gives the
#: person themself (their lines are the microphone's, never "Others").
#: Inside the region a speaker's block is found by its avatar image (the name
#: beside it, the words after), else the region's children are the blocks.
#: The capture never clicks anything in the call: captions stay the person's.
#: Zoom / Teams: add a row here (their caption regions are also aria-live).
CAPTION_SITES = {
    "meet.google.com": {
        "region": ['[role="region"][aria-label*="aption" i]', '[role="region"][aria-label*="ubtit" i]',
                   '[role="region"][aria-label*="ntertitel" i]', '[role="region"][aria-label*="ous-titres" i]',
                   '[role="region"][aria-label*="egenda" i]', '[role="region"][aria-label*="字幕"]',
                   '[aria-live][aria-label*="aption" i]', 'div[jsname="dsyhDe"]'],
        "you": ["You", "Du", "Vous", "Tú", "Tu", "Você", "Jij", "Tú (tú)"],
    },
}

#: Runs in the page's MAIN world, at document start of every frame while
#: listening is offered (`prime`), and again when a tab starts listening (a
#: page loaded before). Three parts:
#:  * a REGISTRY, dormant until listening starts: every RTCPeerConnection
#:    the page touches (its prototype's methods wrapped in transparent
#:    proxies: an existing call is caught at its next getStats or
#:    renegotiation), every receiver it reads levels from, and every media
#:    element that plays (`play`) or gets a stream (`srcObject`), held
#:    weakly; nothing else changes for the page.
#:  * the CAPTURE (`start` / `take` / `stop`): every remote WebRTC audio
#:    track — however the page plays it: an element in the page, one never
#:    put in it, inside a closed shadow root, or straight through Web Audio
#:    (D1786) — plus the srcObject tracks of media elements (open shadow
#:    roots and same-origin frames included) and, for a playing file, its
#:    `captureStream()`, de-duplicated by track id and tapped through a
#:    CLONE each, mixed into one 16 kHz mono stream (~20 s at most, in
#:    memory). The page's own playback is untouched: the clones feed a sink
#:    that opens no device. Local tracks (the page's own microphone: a
#:    sender's track, or one with a device id) are never taken.
#:  * the OUTPUT TAP (D1786): `AudioNode.prototype.connect` noted for every
#:    node wired to a (non-offline) context's destination; while listening,
#:    those nodes also feed a ScriptProcessor on that context (pulled
#:    through a zero gain, so the page sounds the same), resampled from the
#:    context's own rate. Contexts wired before the hook are not seen (the
#:    "reload the call page" hint). Per pull: tracks while they carry sound,
#:    else the page's output, never both (no double counting).
#:  * the CAPTIONS reader (D1787, `CAPTION_SITES`): top frame only, while
#:    listening; a MutationObserver on the site's captions region.
#: DIAGNOSTICS (D1787): per tap its way, the track's state, its level over
#: the last 2 s and its receiver's inbound-rtp numbers (packets, level,
#: energy): "sound is arriving but the tap is silent" shows. Counts and
#: levels only, never audio or words.
HOOK_TEMPLATE = r"""(() => {
  const K = "%NAME%", W = window, SITES = %SITES%;
  const had = Object.getOwnPropertyDescriptor(W, K);
  if (had) return had.value.state();
  const AC = W.AudioContext || W.webkitAudioContext, MS = W.MediaStream, PC = W.RTCPeerConnection;
  const WR = W.WeakRef, RA = Reflect.apply, MO = W.MutationObserver, RCV = W.RTCRtpReceiver;
  const AEL = W.EventTarget && W.EventTarget.prototype.addEventListener;
  const pcs = new Set(), pcSeen = new WeakSet(), rcvs = new Set(), rcvSeen = new WeakSet(), played = new Set(), elSeen = new WeakSet();
  let kick = null;
  function wrap(proto, names, note) {
    for (const m of names) {
      const d = proto && Object.getOwnPropertyDescriptor(proto, m);
      if (!d || typeof d.value !== "function") continue;
      const orig = d.value;
      d.value = new Proxy(orig, {apply(t, self, args) { try { note(self); } catch (_) {} return RA(t, self, args); }});
      try { Object.defineProperty(proto, m, d); } catch (_) {}
    }
  }
  const soon = () => { try { if (kick) kick(); } catch (_) {} };
  function notePc(pc) {
    if (!pc || pcSeen.has(pc)) return;
    pcSeen.add(pc); pcs.add(new WR(pc));
    if (AEL) for (const ev of ["track", "connectionstatechange", "negotiationneeded", "signalingstatechange"]) { try { RA(AEL, pc, [ev, soon]); } catch (_) {} }
    soon();
  }
  const getReceivers = PC && PC.prototype.getReceivers, getSenders = PC && PC.prototype.getSenders;
  const rStats = RCV && RCV.prototype.getStats, rSync = RCV && RCV.prototype.getSynchronizationSources;
  if (PC && WR) wrap(PC.prototype, ["setRemoteDescription", "setLocalDescription", "createOffer", "createAnswer",
    "addTrack", "addTransceiver", "addIceCandidate", "getStats", "getReceivers", "getTransceivers", "getSenders"], notePc);
  if (RCV && WR) wrap(RCV.prototype, ["getStats", "getSynchronizationSources", "getContributingSources", "getParameters"],
    (r) => { if (r && !rcvSeen.has(r)) { rcvSeen.add(r); rcvs.add(new WR(r)); soon(); } });
  const ME = W.HTMLMediaElement;
  const noteEl = (el) => { if (el && !elSeen.has(el)) { elSeen.add(el); played.add(new WR(el)); soon(); } };
  if (ME && WR) {
    wrap(ME.prototype, ["play"], noteEl);
    const so = Object.getOwnPropertyDescriptor(ME.prototype, "srcObject");
    if (so && so.set) {
      const oset = so.set;
      so.set = new Proxy(oset, {apply(t, self, args) { try { noteEl(self); } catch (_) {} return RA(t, self, args); }});
      try { Object.defineProperty(ME.prototype, "srcObject", so); } catch (_) {}
    }
  }
  function live(set) { const out = []; for (const r of set) { const v = r.deref(); if (v) out.push(v); else set.delete(r); } return out; }
  // WHAT THE PAGE FINALLY PLAYS (D1786): every node the page wires to an
  // AudioContext's output is noted (dormant: the graph is not touched), and
  // while listening also feeds a tap on that context. A call that decodes its
  // own sound and plays it through Web Audio (Meet: its remote tracks carry
  // digital silence) is heard only here.
  const AN = W.AudioNode, ADN = W.AudioDestinationNode, OAC = W.OfflineAudioContext;
  const connect0 = AN && AN.prototype.connect, disconnect0 = AN && AN.prototype.disconnect;
  const outCtxs = new Set(), outRec = new WeakMap(), outTaps = new Map();
  function outNote(node, o, c) {
    let rec = outRec.get(c);
    if (!rec) { rec = []; outRec.set(c, rec); outCtxs.add(new WR(c)); }
    if (!rec.some((e) => e.r.deref() === node && e.o === o)) rec.push({r: new WR(node), o});
    if (active) { const t = wireOut(c); if (t) { try { RA(connect0, node, [t.sp, o, 0]); } catch (_) {} } }
  }
  function outForget(node, c, o) {
    const rec = outRec.get(c);
    if (rec) for (let i = rec.length - 1; i >= 0; i--) { const n = rec[i].r.deref(); if (!n || (n === node && (o == null || rec[i].o === o))) rec.splice(i, 1); }
  }
  if (connect0 && ADN && WR) {
    const isOut = (d) => d instanceof ADN && d.context && !(OAC && d.context instanceof OAC);
    try {
      AN.prototype.connect = new Proxy(connect0, {apply(t, self, args) {
        const r = RA(t, self, args);
        try { if (isOut(args[0])) outNote(self, args[1] | 0, args[0].context); } catch (_) {}
        return r;
      }});
      AN.prototype.disconnect = new Proxy(disconnect0, {apply(t, self, args) {
        const r = RA(t, self, args);
        try {
          const d = args[0], c = self.context;
          if (args.length === 0) outForget(self, c, null);                       // every edge went, ours too
          else if (typeof d === "number") outForget(self, c, d);
          else if (isOut(d)) {
            outForget(self, c, typeof args[1] === "number" ? args[1] : null);
            const tp = outTaps.get(c);
            if (tp && !(outRec.get(c) || []).some((e) => e.r.deref() === self)) RA(disconnect0, self, [tp.sp]);
          }
        } catch (_) {}
        return r;
      }});
    } catch (_) {}
  }
  // This frame's remote audio tracks ([track, receiver]) and its own outgoing
  // tracks (by object: a remote track's id is its far end's sender id, which
  // a loopback shares).
  function calls() {
    const remote = [], local = new Set(), seen = new Set();
    let sending = 0, sendingLive = 0;
    for (const pc of live(pcs)) {
      if (pc.connectionState === "closed" || pc.signalingState === "closed") continue;
      try { for (const r of RA(getReceivers, pc, [])) { const t = r.track; if (t && t.kind === "audio" && t.readyState === "live" && !seen.has(t)) { seen.add(t); remote.push([t, r]); } } } catch (_) {}
      try { for (const s of RA(getSenders, pc, [])) {
        const t = s.track;
        if (t && t.kind === "audio") { local.add(t); sending++; if (t.readyState === "live" && t.enabled && !t.muted) sendingLive++; }
        else if (!t) { try { const p = s.getParameters && s.getParameters(); if (p && p.codecs && p.codecs.some((c) => /^audio\//.test(c.mimeType))) sending++; } catch (_) {} }
      } } catch (_) {}
    }
    for (const r of live(rcvs)) { const t = r.track; if (t && t.kind === "audio" && t.readyState === "live" && !seen.has(t)) { seen.add(t); remote.push([t, r]); } }
    return {remote, local, sending, sendingLive};
  }
  function* roots(doc, depth) {
    yield doc;
    const walk = doc.createTreeWalker(doc, 1);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      if (n.shadowRoot) yield* roots(n.shadowRoot, depth);
      if (depth < 3 && n.tagName === "IFRAME") { try { const d = n.contentDocument; if (d) yield* roots(d, depth + 1); } catch (_) {} }
    }
  }
  function frames(doc, depth, out) {
    for (const f of doc.querySelectorAll("iframe")) {
      try { const w = f.contentWindow, d = Object.getOwnPropertyDescriptor(w, K); if (d) { out.push(d.value); if (depth < 3) frames(f.contentDocument, depth + 1, out); } } catch (_) {}
    }
    return out;
  }
  let ctx = null, proc = null, trackSrc = null, taps = new Map(), caps = new WeakMap(), active = false, timer = null, meterT = null;
  let dropped = 0, nRemote = 0, nEls = 0, sending = 0, sendingLive = 0, elKinds = {a: 0, v: 0}, using = null;
  const MAX_SAMPLES = 16000 * 20, HEARD = 0.0005, abuf = new Float32Array(2048), srcs = new Set();
  // One sound source at 16 kHz: a context's samples brought down by averaging
  // (any device rate: 48 k, 44.1 k, a Bluetooth 24 k), queued in memory.
  function source(kind) {
    const s = {kind, q: [], n: 0, pos: 0, cur: 0, hist: []};
    s.push = (x, rate) => {
      const step = rate / 16000, out = new Float32Array(Math.ceil(x.length / step) + 1);
      let k = 0, sq = 0, pos = s.pos;
      while (pos < x.length) {
        const a = Math.floor(pos), z = Math.min(x.length, Math.max(a + 1, Math.floor(pos + step)));
        let sum = 0; for (let i = a; i < z; i++) sum += x[i];
        const v = sum / (z - a); out[k++] = v; sq += v * v; pos += step;
      }
      s.pos = pos - x.length;
      if (!k) return;
      const r = Math.sqrt(sq / k); if (r > s.cur) s.cur = r;
      s.q.push(out.subarray(0, k)); s.n += k;
      while (s.n > MAX_SAMPLES) { s.n -= s.q.shift().length; dropped++; }
    };
    s.level = () => Math.max(s.cur, s.hist.length ? Math.max.apply(null, s.hist) : 0);
    s.drain = () => { const all = new Float32Array(s.n); let o = 0; for (const c of s.q) { all.set(c, o); o += c.length; } s.q = []; s.n = 0; return all; };
    srcs.add(s);
    return s;
  }
  // The tracks' mix: a context of our own whose sink opens no device.
  function ensure() {
    if (ctx) return;
    // No output device at all (D1789): an AudioContext opens the default
    // speaker even with nothing wired to it, a second playout stream beside
    // the call's own, which the call's echo cancelling does not expect.
    try { ctx = new AC({sinkId: {type: "none"}}); } catch (_) { ctx = new AC(); }
    trackSrc = source("tracks");
    proc = ctx.createScriptProcessor(4096, 1, 1);
    proc.onaudioprocess = (e) => { if (active) trackSrc.push(e.inputBuffer.getChannelData(0), ctx.sampleRate); };
    RA(connect0 || AN.prototype.connect, proc, [ctx.createMediaStreamDestination()]);
  }
  // A tap on a page context's output: everything the page wires to its
  // destination also reaches a mono ScriptProcessor (stereo downmixed by
  // the node), which feeds a zero gain to the destination so it is pulled:
  // the page's sound is unchanged. (An AudioWorklet needs a module URL a
  // strict CSP such as Meet's refuses.)
  function wireOut(c) {
    let t = outTaps.get(c);
    if (t) return t;
    if (c.state === "closed" || typeof c.createScriptProcessor !== "function") return null;
    const sp = c.createScriptProcessor(4096, 1, 1), mute = c.createGain(), src = source("out");
    mute.gain.value = 0;
    sp.onaudioprocess = (e) => { if (active) src.push(e.inputBuffer.getChannelData(0), c.sampleRate); };
    RA(connect0, sp, [mute]); RA(connect0, mute, [c.destination]);
    t = {c, sp, mute, src};
    outTaps.set(c, t);
    for (const e of outRec.get(c) || []) { const n = e.r.deref(); if (n) { try { RA(connect0, n, [sp, e.o, 0]); } catch (_) {} } }
    return t;
  }
  function unwireOut(t) {
    for (const e of outRec.get(t.c) || []) { const n = e.r.deref(); if (n) { try { RA(disconnect0, n, [t.sp]); } catch (_) {} } }
    try { RA(disconnect0, t.sp, []); } catch (_) {} try { RA(disconnect0, t.mute, []); } catch (_) {}
    srcs.delete(t.src); outTaps.delete(t.c);
  }
  function outScan() {
    for (const c of live(outCtxs)) {
      const t = outTaps.get(c);
      if (c.state === "closed") { if (t) unwireOut(t); outCtxs.forEach((r) => { if (r.deref() === c) outCtxs.delete(r); }); }
      else if (!t && (outRec.get(c) || []).some((e) => e.r.deref())) wireOut(c);
    }
  }
  // Which sound is the call, per pull: the tracks while they carry sound
  // (cleaner: the call only), else the page's output; never both, so a track
  // the page also plays through Web Audio is not counted twice.
  function pick() {
    const outs = Array.from(outTaps.values()).map((t) => t.src);
    if (trackSrc && trackSrc.level() >= HEARD) using = "tracks";
    else if (outs.some((s) => s.level() >= HEARD)) using = "out";
    const chosen = using === "out" ? outs : using === "tracks" && trackSrc ? [trackSrc] : trackSrc ? [trackSrc] : outs;
    const parts = [];
    for (const s of srcs) { const a = s.drain(); if (chosen.indexOf(s) >= 0 && a.length) parts.push(a); }
    if (!parts.length) return null;
    const L = Math.max.apply(null, parts.map((a) => a.length)), out = new Int16Array(L);
    for (let i = 0; i < L; i++) {
      let v = 0; for (const a of parts) if (i < a.length) v += a[i];
      v = Math.max(-1, Math.min(1, v)); out[i] = v < 0 ? v * 32768 : v * 32767;
    }
    return out;
  }
  // A microphone's track names its device; a remote track's "device" is its own id.
  function isDevice(t) { try { const s = t.getSettings(); return !!(s && s.deviceId && s.deviceId !== t.id); } catch (_) { return false; } }
  function drop(tap) {
    try { tap.node.disconnect(); } catch (_) {} try { tap.an.disconnect(); } catch (_) {} try { tap.clone.stop(); } catch (_) {}
  }
  function tapOf(t, r, src) {
    ensure();
    const clone = t.clone(), node = ctx.createMediaStreamSource(new MS([clone])), an = ctx.createAnalyser();
    an.fftSize = 2048;
    node.connect(an); an.connect(proc);
    if (AEL) for (const ev of ["mute", "unmute", "ended"]) { try { RA(AEL, t, [ev, soon]); } catch (_) {} }
    return {t, r, src, way: "clone", node, an, clone, hist: [], st: null};
  }
  // Each tap's level, 4 times a second: the loudest of the last 2 s.
  function meter() {
    for (const tap of taps.values()) {
      let m = 0;
      try { tap.an.getFloatTimeDomainData(abuf); let s = 0; for (let i = 0; i < abuf.length; i++) s += abuf[i] * abuf[i]; m = Math.sqrt(s / abuf.length); } catch (_) {}
      tap.hist.push(m); if (tap.hist.length > 8) tap.hist.shift();
    }
    for (const s of srcs) { s.hist.push(s.cur); s.cur = 0; if (s.hist.length > 8) s.hist.shift(); }
  }
  const lvl = (tap) => tap.hist.length ? Math.max.apply(null, tap.hist) : 0;
  // The receiver's numbers, once a second: does sound reach the page at all?
  function stats(tap) {
    const r = tap.r;
    if (!r || !rStats) return;
    let ssl = null;
    try {
      const now = [Date.now(), W.performance ? W.performance.timeOrigin + W.performance.now() : 0];
      for (const s of RA(rSync, r, [])) if (typeof s.audioLevel === "number" && now.some((n) => Math.abs(n - s.timestamp) < 2000)) ssl = Math.max(ssl || 0, s.audioLevel);
    } catch (_) {}
    RA(rStats, r, []).then((rep) => {
      rep.forEach((s) => {
        if (s.type !== "inbound-rtp" || (s.kind || s.mediaType) !== "audio") return;
        const at = Date.now(), p = tap.st;
        const cur = {at, pk: s.packetsReceived || 0, en: s.totalAudioEnergy || 0, lv: typeof s.audioLevel === "number" ? s.audioLevel : null};
        if (p) {
          const dt = Math.max(0.2, (at - p.at) / 1000);
          cur.pps = Math.round(Math.max(0, cur.pk - p.pk) / dt);
          cur.eps = Math.max(0, cur.en - p.en) / dt;
        }
        cur.ssl = ssl;
        tap.st = cur;
      });
    }).catch(() => {});
  }
  function scan() {
    if (!active) return;
    const want = new Map();
    const own = calls(), local = own.local;
    let remote = own.remote;
    sending = own.sending; sendingLive = own.sendingLive;
    for (const api of frames(document, 0, [])) {
      try { const c = api.calls(); remote = remote.concat(c.remote); c.local.forEach((i) => local.add(i)); sending += c.sending; sendingLive += c.sendingLive; } catch (_) {}
    }
    for (const [t, r] of remote) if (!local.has(t)) want.set(t.id, [t, r, "rtc"]);
    nRemote = want.size;
    const els = new Set(live(played));
    for (const r of roots(document, 0)) for (const el of r.querySelectorAll("audio,video")) els.add(el);
    let n = 0, ka = 0, kv = 0;
    for (const el of els) {
      if (el.tagName === "VIDEO") kv++; else ka++;
      const s = el.srcObject;
      if (s && typeof s.getAudioTracks === "function") {
        for (const t of s.getAudioTracks()) if (t.readyState === "live" && !local.has(t) && !isDevice(t) && !want.has(t.id)) { want.set(t.id, [t, null, "el"]); n++; }
        continue;
      }
      if (!el.currentSrc || el.paused || el.muted || el.volume === 0) continue;
      let c = caps.get(el);
      if (!c || c.src !== el.currentSrc) {
        try { const st = el.captureStream ? el.captureStream() : null; c = {src: el.currentSrc, st}; caps.set(el, c); } catch (_) { c = {src: el.currentSrc, st: null}; caps.set(el, c); }
      }
      if (c.st) for (const t of c.st.getAudioTracks()) if (t.readyState === "live" && !want.has(t.id)) { want.set(t.id, [t, null, "file"]); n++; }
    }
    nEls = n; elKinds = {a: ka, v: kv};
    for (const [id, tap] of taps) {
      const w = want.get(id);
      if (!w || w[0] !== tap.t || tap.t.readyState !== "live") { drop(tap); taps.delete(id); }
      else if (w[1] && !tap.r) tap.r = w[1];
    }
    for (const [id, w] of want) {
      if (taps.has(id)) continue;
      try { taps.set(id, tapOf(w[0], w[1], w[2])); } catch (_) {}
    }
    for (const tap of taps.values()) stats(tap);
    if (ctx && ctx.state === "suspended") ctx.resume().catch(() => {});
    outScan();
    capScan();
  }
  // ---- the call's own captions (D1787) ----
  const host = (location.hostname || "").toLowerCase();
  const site = W === W.top ? Object.keys(SITES).find((k) => host === k || host.endsWith("." + k)) : null;
  const AD = site ? SITES[site] : null;
  let capReg = null, capObs = null, capT = null, capN = 0, capQ = [], capAt = 0;
  const capIds = new WeakMap(), capLive = new Map();
  function words(el) {
    let out = "";
    const walk = el.ownerDocument.createTreeWalker(el, 4);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      let p = n.parentElement, skip = false;
      while (p && p !== el.parentElement) { if (p.tagName === "BUTTON" || p.getAttribute("role") === "button" || p.getAttribute("aria-hidden") === "true") { skip = true; break; } p = p.parentElement; }
      if (!skip) out += " " + n.nodeValue;
    }
    return out.replace(/\s+/g, " ").trim();
  }
  function capFind() {
    for (const r of roots(document, 3)) {
      for (const sel of AD.region) { try { const el = r.querySelector(sel); if (el) return el; } catch (_) {} }
    }
    return null;
  }
  const CTRL = new RegExp("^(?:" + %CTRL% + ")(?: ?\\(.*\\))?$", "i"), YOUT = /\s*\((you|du|vous|tú|tu|você)\)\s*$/i;
  function capBlocks(reg) {
    const out = [], done = new Set();
    for (const img of reg.querySelectorAll("img")) {
      let head = img.parentElement;
      while (head && head !== reg && !words(head)) head = head.parentElement;
      if (!head || head === reg) continue;
      const name = words(head);
      if (CTRL.test(name.replace(YOUT, "").trim())) continue;   // a control label, never a speaker (D1793)
      let b = head;
      while (b.parentElement && b.parentElement !== reg && words(b) === name) b = b.parentElement;
      if (done.has(b)) continue;
      done.add(b);
      let text = "";
      if (b !== head) for (const c of b.children) if (!c.contains(head)) text += " " + words(c);
      text = text.trim();
      if (!text) { const all = words(b); text = all.startsWith(name) && all !== name ? all.slice(name.length).trim() : ""; }
      out.push({el: b, who: name.slice(0, 60), text});
    }
    if (out.length) return out;
    const kidsOf = (el) => Array.from(el.children).filter((c) => words(c));
    const blockish = (el) => { const k = kidsOf(el); return k.length >= 2 && words(k[0]).length <= 60; };
    let n = reg;
    while (kidsOf(n).length === 1 && !blockish(kidsOf(n)[0])) n = kidsOf(n)[0];
    for (const b of kidsOf(n)) {
      const kids = Array.from(b.children).filter((c) => words(c));
      if (kids.length >= 2 && words(kids[0]).length <= 60) out.push({el: b, who: CTRL.test(words(kids[0]).replace(YOUT, "").trim()) ? "" : words(kids[0]), text: kids.slice(1).map(words).join(" ")});
      else { const t = words(b); if (t) out.push({el: b, who: "", text: t}); }
    }
    return out;
  }
  function capPush(e) { capQ.push(e); if (capQ.length > 200) capQ.shift(); capAt = Date.now(); }
  function capParse() {
    capT = null;
    if (!active || !capReg) return;
    const now = Date.now(), seen = new Set();
    if (capReg.isConnected) {
      for (const {el, who, text} of capBlocks(capReg)) {
        let id = capIds.get(el);
        if (!id) { id = ++capN; capIds.set(el, id); }
        seen.add(id);
        if (AD.you.indexOf(who) >= 0) continue;   // the person: the microphone's line
        let st = capLive.get(id);
        if (!st) { st = {who, text: "", done: "", at: now, fin: true}; capLive.set(id, st); }
        if (who) st.who = who;
        if (text && text !== st.text) { st.text = text; st.at = now; st.fin = false; capPush({k: id, who: st.who, text: text.slice(st.done.length && text.startsWith(st.done) ? st.done.length : 0).trim(), final: false}); }
      }
    }
    // A block is final once it has not changed for 2.5 s, or is gone; words
    // added to it later are a new line (only the new words).
    for (const [id, st] of capLive) {
      const gone = !seen.has(id);
      if (!st.fin && (gone || now - st.at > 2500)) {
        st.fin = true;
        const tail = (st.done && st.text.startsWith(st.done) ? st.text.slice(st.done.length) : st.text).trim();
        if (tail) capPush({k: id, who: st.who, text: tail, final: true});
        st.done = st.text;
      }
      if (gone && st.fin) capLive.delete(id);
    }
  }
  function capScan() {
    if (!AD || !MO) return;
    const reg = capFind();
    if (reg !== capReg) {
      if (capObs) capObs.disconnect();
      capObs = null; capReg = reg;
      if (reg) { capObs = new MO(() => { if (!capT) capT = setTimeout(capParse, 150); }); capObs.observe(reg, {childList: true, subtree: true, characterData: true}); }
    }
    capParse();
  }
  function capState() { return !AD ? "none" : !capReg ? "off" : capAt && Date.now() - capAt < 30000 ? "lines" : "on"; }
  function capStop() { if (capObs) capObs.disconnect(); capObs = null; capReg = null; capQ = []; capLive.clear(); if (capT) clearTimeout(capT); capT = null; }
  function b64(u8) { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); }
  const r4 = (v) => v == null ? null : Math.round(v * 10000) / 10000;
  const api = {
    calls,
    state() {
      const tl = [];
      for (const tap of taps.values()) {
        const t = tap.t, s = tap.st || {};
        tl.push({way: tap.way, src: tap.src, rs: t.readyState, m: t.muted ? 1 : 0, e: t.enabled ? 1 : 0, rms: r4(lvl(tap)),
                 pps: s.pps == null ? null : s.pps, lv: s.lv == null ? (s.ssl == null ? null : r4(s.ssl)) : r4(s.lv),
                 eps: s.eps == null ? null : Math.round(s.eps * 1e6) / 1e6});
      }
      for (const t of outTaps.values()) tl.push({way: "out", src: "ctx", rs: t.c.state, rate: t.c.sampleRate, rms: r4(t.src.level())});
      return {active, taps: taps.size, outs: outTaps.size, remote: nRemote, els: nEls, ctx: ctx ? ctx.state : null,
              rate: ctx ? ctx.sampleRate : null, using, sending, sending_live: sendingLive, ek: elKinds, cap: capState(), tl: tl.slice(0, 12)};
    },
    start() {
      if (!active) {
        active = true; kick = () => setTimeout(scan, 50);
        scan(); timer = setInterval(scan, 1000); meterT = setInterval(meter, 250);
      }
      return api.state();
    },
    take() {
      if (!active) return null;
      const st = api.state();
      st.dropped = dropped;
      if (capQ.length) { st.caps = capQ; capQ = []; }
      const all = pick();
      st.using = using;
      st.pcm = all ? b64(new Uint8Array(all.buffer)) : "";
      return st;
    },
    stop() {
      active = false; kick = null; clearInterval(timer); clearInterval(meterT); timer = null; meterT = null;
      for (const [, tap] of taps) drop(tap);
      for (const t of Array.from(outTaps.values())) unwireOut(t);
      taps.clear(); srcs.clear(); capStop(); using = null;
      if (ctx) ctx.close().catch(() => {});
      ctx = null; proc = null; trackSrc = null;
      return true;
    },
  };
  Object.defineProperty(W, K, {value: api, enumerable: false, configurable: false, writable: false});
  return api.state();
})()"""


def build_hook(sites: dict | None = None) -> str:
    """HOOK_JS for a captions adapter table (tests add a local site)."""
    return HOOK_TEMPLATE.replace("%NAME%", NAME).replace("%SITES%", json.dumps(CAPTION_SITES if sites is None else sites)).replace("%CTRL%", json.dumps(CONTROL_LABEL))


HOOK_JS = build_hook()
START_JS = "window[%s] ? window[%s].start() : null" % (json.dumps(NAME), json.dumps(NAME))
TAKE_JS = "window[%s] ? window[%s].take() : null" % (json.dumps(NAME), json.dumps(NAME))
STOP_JS = "window[%s] ? window[%s].stop() : true" % (json.dumps(NAME), json.dumps(NAME))


# ---- who is speaking, from the page (D1787) ----------------------------------------------

#: WHO IS SPEAKING, per site (D1787): read from the page's own DOM in an
#: ISOLATED world (the page cannot see or change it), never a screenshot or a
#: model. ASSUMED Meet shape (no real Meet to open; every signal is optional):
#:  * `tiles`: a participant's tile carries a participant id attribute;
#:  * `name`: its name is an attribute (`data-self-name` on the person's own
#:    tile, `data-participant-name`), else the tile's shortest visible text;
#:  * `speaking`: an explicit speaking mark inside a tile, if the site has one;
#:    else a tile whose ring (box-shadow / outline) differs from the other
#:    tiles', else small elements in the tile (the level bars) changing
#:    class/style within the last 0.6 s;
#:  * `people`: the People panel's list items (aria-label = the name; "(You)"
#:    marks the person);
#:  * the captions region (CAPTION_SITES): a block whose words change names
#:    its speaker for 1.5 s (the strongest signal).
SPEAKER_SITES = {
    "meet.google.com": {
        "tiles": ["[data-participant-id]", "[data-requested-participant-id]"],
        "name": ["data-self-name", "data-participant-name"],
        "self": ["[data-self-name]"],
        "speaking": ['[data-is-speaking="true"]', '[data-speaking="true"]', '[aria-label*="is speaking" i]'],
        "people": ['[role="list"][aria-label*="articipant" i] [role="listitem"]',
                   '[role="list"][aria-label*="eilnehmer" i] [role="listitem"]'],
        #: Someone shares a screen (D1800, `browser_call_screen`), ASSUMED Meet
        #: shape: an element labelled so, else a short visible text line
        #: ("Sina is presenting", "You are presenting", "Sina (Presentation)").
        "presenting": ['[aria-label*="is presenting" i]', '[aria-label*="are presenting" i]',
                       '[aria-label*="stop presenting" i]', '[data-tooltip*="is presenting" i]'],
        "presenting_text": r"^(?:.{1,60} is presenting|you are presenting|.{1,60} \(presentation\)|"
                           r".{1,60}'s presentation)$",
    },
}

SPEAKER_TEMPLATE = r"""(() => {
  const K = "__frspk", W = window, AD = %ADAPTER%, CAP = %CAPTIONS%;
  if (W[K]) return W[K].take();
  const TS = AD.tiles.join(","), now = () => Date.now(), YOU = /\s*\((you|du|vous|tú|tu|você)\)\s*/i;
  let tl = [], lastKey = "", joined = [], left = [], me = "", base = null, seen = new Map(), nTiles = 0;
  // Someone shares a screen (D1800): true / false, null when the site has no signal; every 2 s.
  let presenting = null, presAt = 0;
  const PRES_RE = AD.presenting_text ? new RegExp(AD.presenting_text, "i") : null;
  function presentingNow() {
    if (!AD.presenting && !PRES_RE) return null;
    for (const sel of AD.presenting || []) { try { if (document.querySelector(sel)) return true; } catch (_) {} }
    if (PRES_RE && document.body) {
      const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let n = 0, node;
      while ((node = w.nextNode()) && n++ < 4000) {
        const s = (node.nodeValue || "").trim();
        if (s && s.length <= 80 && PRES_RE.test(s)) return true;
      }
    }
    return false;
  }
  const act = new WeakMap(), observed = new WeakSet(), capText = new WeakMap(), capAt = new Map();
  const mo = new MutationObserver((ms) => {
    const t = now();
    for (const m of ms) {
      const el = m.target;
      if (!el || el.nodeType !== 1 || el.tagName === "VIDEO" || el.tagName === "CANVAS") continue;
      if (el.offsetWidth > 64 || el.offsetHeight > 64) continue;   // a hover overlay, not the level bars
      const tile = el.closest(TS);
      if (tile) act.set(tile, t);
    }
  });
  const CTRL = new RegExp("^(?:" + %CTRL% + ")(?: ?\\(.*\\))?$", "i");
  function words(el) { return (el.textContent || "").replace(/\s+/g, " ").trim(); }
  // A control label (button, tooltip, icon ligature, device name) is never a name (D1793).
  function isCtrl(t) { return !t || CTRL.test(t.replace(YOU, " ").trim()); }
  function leafName(root) {
    let best = "";
    for (const el of root.querySelectorAll("*")) {
      if (el.children.length || el.closest("button,[role=button],[aria-label],[data-tooltip],[aria-hidden=true]") || el.offsetParent === null) continue;
      const t = words(el);
      if (isCtrl(t)) continue;
      if (t.length >= 2 && t.length <= 60 && (!best || t.length < best.length)) best = t;
    }
    return best;
  }
  function nameOf(tile) {
    for (const a of AD.name) {
      const host = tile.hasAttribute(a) ? tile : tile.querySelector("[" + a + "]");
      const v = host && host.getAttribute(a);
      if (v && v.trim() && !isCtrl(v.trim())) return v.trim().slice(0, 60);
    }
    const lf = leafName(tile).replace(YOU, "").trim().slice(0, 60);
    return isCtrl(lf) ? "" : lf;
  }
  function tiles() {
    const out = [];
    for (const el of document.querySelectorAll(TS)) if (!el.parentElement || !el.parentElement.closest(TS)) out.push(el);
    return out.slice(0, 64);
  }
  function ring(el) { try { const s = getComputedStyle(el); return (s.boxShadow || "") + "|" + (s.outlineStyle !== "none" ? s.outlineColor : ""); } catch (_) { return ""; } }
  function poll() {
    const t = now(), speaking = new Map(), names = new Set();
    for (const sel of AD.self) { const el = document.querySelector(sel); const v = el && el.getAttribute("data-self-name"); if (v && v.trim() && !isCtrl(v.trim())) me = v.trim().slice(0, 60); }
    let panel = false;
    for (const sel of AD.people) for (const li of document.querySelectorAll(sel)) {
      panel = true;
      let n = (li.getAttribute("aria-label") || leafName(li)).trim();
      if (YOU.test(n) || YOU.test(words(li))) { n = n.replace(YOU, " ").trim(); if (n && !me) me = n.slice(0, 60); }
      if (n && !isCtrl(n)) names.add(n.slice(0, 60));
    }
    if (t - presAt >= 2000) { presAt = t; try { presenting = presentingNow(); } catch (_) { presenting = null; } }
    const ts = tiles(), rings = ts.map((el) => ring(el) + ring(el.firstElementChild || el)), count = new Map();
    nTiles = ts.length;
    for (const r of rings) count.set(r, (count.get(r) || 0) + 1);
    let common = null, most = 0;
    for (const [r, c] of count) if (c > most) { most = c; common = r; }
    ts.forEach((tile, i) => {
      if (!observed.has(tile)) { observed.add(tile); mo.observe(tile, {attributes: true, subtree: true, attributeFilter: ["class", "style"]}); }
      const n = nameOf(tile);
      if (!n) return;
      names.add(n);
      let how = null;
      if (AD.speaking.some((s) => { try { return tile.matches(s) || !!tile.querySelector(s); } catch (_) { return false; } })) how = "mark";
      else if (ts.length > 1 && most < ts.length && rings[i] !== common && /rgb|#/.test(rings[i])) how = "ring";
      else if (t - (act.get(tile) || 0) < 600) how = "bars";
      if (how && !speaking.has(n)) speaking.set(n, how);
    });
    // The captions name whoever's words are changing (the strongest signal).
    let reg = null;
    for (const sel of CAP.region || []) { try { reg = document.querySelector(sel); } catch (_) {} if (reg) break; }
    if (reg) for (const img of reg.querySelectorAll("img")) {
      let head = img.parentElement;
      while (head && head !== reg && !words(head)) head = head.parentElement;
      if (!head || head === reg) continue;
      const n = words(head).slice(0, 60);
      if (isCtrl(n)) continue;   // a control label, never a speaker (D1793)
      let b = head;
      while (b.parentElement && b.parentElement !== reg && words(b) === words(head)) b = b.parentElement;
      const w = words(b);
      if (capText.get(b) !== w) { if (capText.has(b) || w !== n) capAt.set(n, t); capText.set(b, w); }
    }
    for (const [n, at] of capAt) { if (t - at < 1500) speaking.set(n, "captions"); else if (t - at > 60000) capAt.delete(n); }
    const you = new Set([me, "You", "Du", "Vous", "Tú", "Tu", "Você"].concat(CAP.you || []).filter(Boolean));
    const cur = Array.from(speaking.entries()).filter(([n]) => !you.has(n)).sort((a, b) => (b[1] === "captions") - (a[1] === "captions"));
    const key = cur.map((x) => x[0]).join("\u0001");
    if (key !== lastKey) { lastKey = key; tl.push([t / 1000, cur.map((x) => x[0]), cur.map((x) => x[1])]); if (tl.length > 400) tl.shift(); }
    // Who is in the call: joins after the first 1.5 s; leaves only from the People panel.
    for (const n of names) {
      if (you.has(n)) continue;
      if (!seen.has(n) && base !== null && t - base > 1500) joined.push([t / 1000, n]);
      seen.set(n, t);
    }
    if (base === null) base = t;
    if (panel) for (const [n, at] of seen) if (at < t) { left.push([t / 1000, n]); seen.delete(n); }
    if (joined.length > 50) joined.splice(0, joined.length - 50);
    if (left.length > 50) left.splice(0, left.length - 50);
  }
  const timer = setInterval(() => { try { poll(); } catch (_) {} }, 250);
  const api = {
    take() {
      const out = {tl, joined, left, me, people: seen.size, tiles: nTiles, presenting, now: lastKey ? lastKey.split("\u0001") : []};
      tl = []; joined = []; left = [];
      return out;
    },
    stop() { clearInterval(timer); mo.disconnect(); return true; },
  };
  Object.defineProperty(W, K, {value: api, enumerable: false, configurable: true});
  try { poll(); } catch (_) {}
  return api.take();
})()"""
SPEAKER_TAKE_JS = "window.__frspk ? window.__frspk.take() : null"
SPEAKER_STOP_JS = "window.__frspk ? (window.__frspk.stop(), delete window.__frspk) : true"


def _site_row(table: dict, site: str):
    return next((v for k, v in table.items() if site == k or site.endswith("." + k)), None)


# ---- the call ending on its own (D1792) -------------------------------------------------

#: A site's call page, by path: leaving it (the address no longer names the
#: same call) ends listening as "left the call". Sites not listed end only
#: when the tab leaves the site.
CALL_PATHS = {
    "meet.google.com": re.compile(r"^/([a-z]{3,}-[a-z]{3,}-[a-z]{3,})(?:[/?#]|$)"),
}
#: The page checks (address, call presence) at most this often.
PAGE_CHECK_S = 2.0
#: The call's own page says no one is there (the adapter's tiles gone) AND no
#: remote or own audio track is live, for this long: the call ended.
CALL_GONE_S = 8.0
#: Stopping waits at most this long for the recognisers' last lines.
FLUSH_S = 6.0


def page_left(start_url, url, site: str) -> str | None:
    """Why the tab is no longer the call it listened to: "closed" (no view),
    "moved" (another site, or no web page), "call" (the same site, but not
    the call page it started on, `CALL_PATHS`), else None."""
    from urllib.parse import urlsplit

    from fused_render import browser_policy as bp
    from fused_render.shell import browser_sites

    if url is None:
        return "closed"
    if not bp.is_web_url(url) or browser_sites.site_key(url) != site:
        return "moved"
    pat = _site_row(CALL_PATHS, site)
    if pat is None or not start_url:
        return None
    try:
        first = pat.match(urlsplit(start_url).path or "/")
        now = pat.match(urlsplit(url).path or "/")
    except ValueError:
        return None
    if first is None:
        return None   # it did not start on a call page: nothing to leave
    return None if now is not None and now.group(1) == first.group(1) else "call"


class CallPresence:
    """The site adapter's word that the call ended (D1792): once the page
    showed people in the call, no tiles and no live audio track either way
    for CALL_GONE_S is the end. A page whose adapter never saw a tile never
    ends this way (a changed page layout must not stop listening)."""

    def __init__(self, gone_s: float = CALL_GONE_S):
        self.gone_s = gone_s
        self.seen = False
        self.empty_since: float | None = None

    def step(self, now: float, tiles, remote, sending) -> bool:
        if not isinstance(tiles, (int, float)):
            return False
        if tiles > 0:
            self.seen, self.empty_since = True, None
            return False
        if not self.seen or (remote or 0) > 0 or (sending or 0) > 0:
            self.empty_since = None
            return False
        if self.empty_since is None:
            self.empty_since = now
        return now - self.empty_since >= self.gone_s


def speaker_js(site: str) -> str | None:
    """The isolated world's script for ``site`` (a site key), or None."""
    ad = _site_row(SPEAKER_SITES, site)
    if ad is None:
        return None
    cap = _site_row(CAPTION_SITES, site) or {}
    return SPEAKER_TEMPLATE.replace("%ADAPTER%", json.dumps(ad)).replace("%CAPTIONS%", json.dumps(cap)).replace("%CTRL%", json.dumps(CONTROL_LABEL))


def dominant(timeline, a: float, b: float, pad: float = 0.5):
    """The name marked speaking for most of [a, b] (epoch seconds) in
    ``timeline`` (sorted (t, [names]) changes, each holding until the next),
    or None when no one was. Overlapping speakers each count their own time;
    the one heard longest wins (D1787)."""
    a, b = a - pad, b + pad
    acc: dict = {}
    items = list(timeline)
    for i, (t, names) in enumerate(items):
        end = items[i + 1][0] if i + 1 < len(items) else max(b, t)
        lo, hi = max(a, t), min(b, end)
        if hi > lo:
            for n in names:
                acc[n] = acc.get(n, 0.0) + (hi - lo)
    return max(acc, key=lambda n: (acc[n], n)) if acc else None

#: Below this RMS (16-bit full scale = 1) a stretch is silence (~-50 dBFS).
VOICED_RMS = 0.003
#: A tap whose level stays under this (float full scale = 1) captured nothing.
TAP_HEARD = 0.0005


def _num(v):
    return v if isinstance(v, (int, float)) and not isinstance(v, bool) else None


def summary(state: dict) -> dict:
    """The capture's state (HOOK_JS `state()`) in the few facts the live
    view's Details and the log say (D1787): voice streams found, whether
    sound reaches the page (its receivers' packets / level / energy; None =
    no receiver to ask), whether a tap captured any, the way in use."""
    tl = [t for t in (state.get("tl") or []) if isinstance(t, dict)]
    asked = [t for t in tl if _num(t.get("pps")) is not None or _num(t.get("lv")) is not None]
    arriving = None
    if asked:
        arriving = any((_num(t.get("lv")) or 0) > 0.01 or (_num(t.get("eps")) or 0) > 0 or (_num(t.get("pps")) or 0) >= 20
                       for t in asked)
    captured = any((_num(t.get("rms")) or 0) >= TAP_HEARD for t in tl)
    ways = sorted({str(t.get("way"))[:16] for t in tl if t.get("way")})
    streams = (_num(state.get("taps")) or 0) + (_num(state.get("outs")) or 0)
    way = state.get("using") if isinstance(state.get("using"), str) and state.get("using") else "+".join(ways)
    return {"streams": int(streams), "arriving": arriving, "captured": captured, "way": str(way)[:40]}


def diag_line(state: dict) -> str:
    """One compact log line of the capture (D1787): counts, states and
    levels only, never audio, never words."""
    sm = summary(state)
    ek = state.get("ek") if isinstance(state.get("ek"), dict) else {}
    yn = {True: "yes", False: "no", None: "?"}

    def f(v, fmt):
        v = _num(v)
        return "-" if v is None else fmt % v

    taps = []
    for t in [t for t in (state.get("tl") or []) if isinstance(t, dict)][:8]:
        if t.get("way") == "out":
            taps.append("out/ctx %s@%s rms=%s" % (str(t.get("rs"))[:9], f(t.get("rate"), "%d"), f(t.get("rms"), "%.4f")))
            continue
        taps.append("%s/%s %s m%s e%s rms=%s pps=%s lv=%s eps=%s" % (
            str(t.get("way"))[:12], str(t.get("src"))[:6], str(t.get("rs"))[:6], f(t.get("m"), "%d"), f(t.get("e"), "%d"),
            f(t.get("rms"), "%.4f"), f(t.get("pps"), "%d"), f(t.get("lv"), "%.3f"), f(t.get("eps"), "%.6f")))
    return ("listen: tab taps=%s outs=%s using=%s remote=%s elements=%s (audio %s, video %s) ctx=%s@%s captions=%s "
            "arriving=%s captured=%s%s") % (
        f(state.get("taps"), "%d"), f(state.get("outs"), "%d"), str(state.get("using") or "-")[:8], f(state.get("remote"), "%d"),
        f(state.get("els"), "%d"), f(ek.get("a"), "%d"), f(ek.get("v"), "%d"), str(state.get("ctx"))[:10],
        f(state.get("rate"), "%d"), str(state.get("cap"))[:6], yn[sm["arriving"]], yn[sm["captured"]],
        (" | " + "; ".join(taps)) if taps else "")


def rms(pcm: bytes) -> float:
    """The RMS level of 16-bit mono PCM, 0..1 (every 4th sample: a level, not a measurement)."""
    import array

    a = array.array("h")
    a.frombytes(pcm[: len(pcm) - len(pcm) % 2])
    if not a:
        return 0.0
    xs = a[::4]
    return (sum(x * x for x in xs) / len(xs)) ** 0.5 / 32768.0


def meter(level: float) -> float:
    """An RMS level as the live view's bar, 0..1: -60 dBFS is empty, -10 full."""
    import math

    if level <= 0:
        return 0.0
    return round(max(0.0, min(1.0, (20 * math.log10(level) + 60) / 50)), 2)


# ---- the document-start registry on every tab (`prime`) ---------------------------------

#: (id(owner), vid) -> the DevTools identifier of the registered hook.
_PRIMED: dict = {}
_PRIMED_LOCK = threading.Lock()


def prime(owner, vid: str) -> None:
    """Register HOOK_JS at document start of view ``vid`` (every frame), so a
    call the page sets up later is known when listening starts (D1786). Any
    thread; the DevTools call runs on a worker. Only while listening is
    offered; once per view."""
    if not enabled() or getattr(owner, "primes_itself", False):
        return   # (a Chrome-backed tab has it from its first document, D1813)
    key = (id(owner), vid)
    with _PRIMED_LOCK:
        if key in _PRIMED:
            return
        _PRIMED[key] = None

    def go() -> None:
        for _ in range(40):   # the view's browser comes up a moment after the view
            try:
                # The script runs at document start only once Page is enabled
                # on the view's DevTools session (measured, CEF 150).
                got = owner.devtools_batch(vid, [("Page.enable", {}), (
                    "Page.addScriptToEvaluateOnNewDocument", {"source": HOOK_JS})], timeout=5.0)
                bad = next((r for r in got if isinstance(r, Exception)), None)
                if bad is not None:
                    raise bad
                out = got[1]
                with _PRIMED_LOCK:
                    if key in _PRIMED:
                        _PRIMED[key] = out.get("identifier")
                return
            except Exception:  # noqa: BLE001 — not up yet, or gone
                if not _main(lambda: owner.has_view(vid)):
                    break
                time.sleep(0.25)
        with _PRIMED_LOCK:
            _PRIMED.pop(key, None)

    threading.Thread(target=go, name="listen-prime", daemon=True).start()


def unprime_all() -> None:
    """Listening is no longer offered: the hook leaves every view's next
    documents (best effort; the hook in an open page stays dormant)."""
    with _PRIMED_LOCK:
        held = list(_PRIMED.items())
        _PRIMED.clear()
    owners = {}
    try:
        from fused_render import browser_engine

        owners = {id(o): o for o in browser_engine.owners()}
    except Exception:  # noqa: BLE001
        pass

    def go() -> None:
        for (oid, vid), ident in held:
            owner = owners.get(oid)
            if owner is None or not ident:
                continue
            try:
                owner.devtools(vid, "Page.removeScriptToEvaluateOnNewDocument", {"identifier": ident}, timeout=3.0)
            except Exception:  # noqa: BLE001 — gone
                pass

    if held:
        threading.Thread(target=go, name="listen-unprime", daemon=True).start()


def prime_all() -> None:
    """Listening became offered: every open web view gets the hook (pages
    already loaded get it when they listen, or at their next load)."""
    try:
        from fused_render import browser_engine

        owners = browser_engine.owners()
    except Exception:  # noqa: BLE001
        return
    for owner in owners:
        for vid in list(getattr(owner, "_views", {})):
            prime(owner, vid)


def forget_view(owner, vid: str) -> None:
    with _PRIMED_LOCK:
        _PRIMED.pop((id(owner), vid), None)


# ---- the shared screen changing (D1783): `browser_screen` -------------------------------

from fused_render.browser_screen import FRAME_BYTES, SAMPLE_S, ScreenWatch, Sampler, frame_diff  # noqa: E402,F401


class TabSource:
    """What the tab plays, pulled from the page's capture (HOOK_JS).
    ``feed(pcm16)`` gets 16 kHz mono signed 16-bit PCM on this source's
    thread, ``info(state)`` what the capture holds (counts only); ``left(why)``
    once when the page left the site or went away."""

    def __init__(self, owner, vid: str, site: str, feed, left, info=None):
        self.owner, self.vid, self.site = owner, vid, site
        self._feed, self._left, self._info = feed, left, info
        self._stop = threading.Event()
        self._started = False
        #: Who is speaking (D1787): the site's adapter in an isolated world.
        self._spk_js = speaker_js(site)
        self._spk_ctx = None
        self._spk_next = 0.0
        self._thread = threading.Thread(target=self._run, name="listen-tab", daemon=True)
        #: `on_frame(frame_bytes, info)` for each screen sample (D1783); set
        #: by the session; `_screen` its sampler (`browser_screen`).
        self.on_frame = None
        self._screen = None
        #: The address it started on and when the page is checked next
        #: (`page_left`, D1792).
        self._start_url: str | None = None
        self._page_next = 0.0

    def start(self) -> None:
        self._thread.start()

    def _page_check(self) -> bool:
        """Still the call it listened to? Otherwise `left(why)` and False."""
        now = time.time()
        if now < self._page_next:
            return True
        self._page_next = now + PAGE_CHECK_S
        state = _main(lambda: self.owner.view_state(self.vid))
        why = page_left(self._start_url, None if state is None else (state.get("url") or ""), self.site)
        if why:
            self._left(why)
            return False
        return True

    def stop(self) -> None:
        self._stop.set()

    def _eval(self, expression: str) -> dict:
        return self.owner.devtools(self.vid, "Runtime.evaluate",
                                   {"expression": expression, "returnByValue": True}, timeout=5.0)

    def _inject(self) -> bool:
        from fused_render import browser_policy as bp
        from fused_render.shell import browser_sites

        state = _main(lambda: self.owner.view_state(self.vid))
        url = None if state is None else (state.get("url") or "")
        if self._start_url is None and url and bp.is_web_url(url) and browser_sites.site_key(url) == self.site:
            self._start_url = url
        why = page_left(self._start_url, url, self.site)
        if why:
            self._left(why)  # closed, another site, or not the call page any more
            return False
        prime(self.owner, self.vid)  # its next documents, from their first line
        self._eval(HOOK_JS)
        self._eval(START_JS)
        return True

    def _speakers(self) -> dict | None:
        """The page's own word on who speaks and who is in the call (D1787),
        from the site's adapter in an ISOLATED world of the top frame (made
        again after a navigation, at most every 2 s). None: no adapter, or
        not now. Never breaks the audio."""
        if not self._spk_js:
            return None
        try:
            expr = SPEAKER_TAKE_JS
            if self._spk_ctx is None:
                if time.time() < self._spk_next:
                    return None
                self._spk_next = time.time() + 2.0
                tree = self.owner.devtools(self.vid, "Page.getFrameTree", {}, timeout=5.0)
                fid = ((tree.get("frameTree") or {}).get("frame") or {}).get("id")
                if not fid:
                    return None
                world = self.owner.devtools(self.vid, "Page.createIsolatedWorld",
                                            {"frameId": fid, "worldName": "fr-listen-speakers"}, timeout=5.0)
                self._spk_ctx = world.get("executionContextId")
                if not isinstance(self._spk_ctx, int):
                    self._spk_ctx = None
                    return None
                expr = self._spk_js
            got = self.owner.devtools(self.vid, "Runtime.evaluate", {"expression": expr, "returnByValue": True,
                                                                     "contextId": self._spk_ctx}, timeout=5.0)
            value = (got.get("result") or {}).get("value")
            if "exceptionDetails" in got or not isinstance(value, dict):
                self._spk_ctx = None
                return None
            return value
        except Exception:  # noqa: BLE001 — the world went with a navigation: made again later
            self._spk_ctx = None
            return None

    def _run(self) -> None:
        misses = 0
        last_log = 0.0
        while not self._stop.is_set():
            try:
                if not self._started:
                    if not self._inject():
                        return
                    self._started = True
                elif not self._page_check():
                    break   # the page's capture is still stopped below
                got = self._eval(TAKE_JS)
                value = (got.get("result") or {}).get("value")
                if not isinstance(value, dict) or "exceptionDetails" in got:
                    self._started = False  # a new document: start it again
                    self._spk_ctx = None
                else:
                    misses = 0
                    pcm = value.pop("pcm", "") or ""
                    spk = self._speakers()
                    if spk is not None:
                        value["spk"] = spk
                    if self._info is not None:
                        self._info(value)
                    if time.time() - last_log > 10:
                        last_log = time.time()
                        # Counts and levels only: never audio, never words (privacy, D1787).
                        logger.info("%s", diag_line(value))
                    if isinstance(pcm, str) and 0 < len(pcm) <= MAX_PULL:
                        self._feed(base64.b64decode(pcm))
                self._screen_step()
            except RuntimeError as exc:
                # The page went with a navigation, or the tab is gone
                # (`has_view` decides at the next inject).
                self._started = False
                misses += 1
                if misses > 20:
                    logger.info("listen: tab capture gave up (%s)", type(exc).__name__)
                    self._left("error")
                    return
            except Exception as exc:  # noqa: BLE001 — never kill the app's thread pool
                logger.debug("listen: tab capture step failed", exc_info=True)
                self._started = False
                misses += 1
                if misses > 20:   # a page that hangs: each miss waited its timeout
                    logger.info("listen: tab capture gave up (%s)", type(exc).__name__)
                    self._left("error")
                    return
            self._stop.wait(PULL_S)
        if self._started:
            try:
                self._eval(STOP_JS)
            except Exception:  # noqa: BLE001 — the page may be gone already
                pass
        if self._spk_ctx is not None:
            try:
                self.owner.devtools(self.vid, "Runtime.evaluate", {"expression": SPEAKER_STOP_JS,
                                                                   "contextId": self._spk_ctx}, timeout=3.0)
            except Exception:  # noqa: BLE001 — gone with the page
                pass
        if self._screen is not None:
            self._screen.stop()

    def _screen_step(self) -> None:
        """The screen sampler's last sample, handed to `on_frame` (D1783)."""
        if self.on_frame is None:
            return
        if self._screen is None:
            self._screen = Sampler(self.owner, self.vid)
        value = self._screen.step()
        if value is not None:
            self.on_frame(value.pop("frame", b""), value)


def _main(fn):
    """`fn()` on the tab host's thread (directly when already there: Stop in
    the bar closes on the main thread, where `run_on_main` refuses)."""
    if threading.current_thread() is threading.main_thread():
        return fn()
    from fused_render import browser_engine

    return browser_engine.run_on_main(fn, 5.0)


class MicSource:
    """The person's microphone through AVAudioEngine, converted to 16 kHz
    mono 16-bit. Needs macOS's microphone permission (asked by `Session`
    first, `browser_media_access`); never started in tests."""

    def __init__(self, feed):
        self._feed = feed
        self._engine = None

    def start(self) -> None:
        import AVFoundation as av

        engine = av.AVAudioEngine.alloc().init()
        node = engine.inputNode()
        source = node.outputFormatForBus_(0)
        target = av.AVAudioFormat.alloc().initWithCommonFormat_sampleRate_channels_interleaved_(
            av.AVAudioPCMFormatInt16, float(RATE), 1, True)
        converter = av.AVAudioConverter.alloc().initFromFormat_toFormat_(source, target)
        if converter is None:
            raise RuntimeError("the microphone's format cannot be converted")

        def tap(buffer, when):
            pcm = convert_buffer(converter, buffer, source, target)
            if pcm:
                self._feed(pcm)

        node.installTapOnBus_bufferSize_format_block_(0, 4096, source, tap)
        ok, err = engine.startAndReturnError_(None)
        if not ok:
            node.removeTapOnBus_(0)
            raise RuntimeError("the microphone did not start")
        self._engine = engine

    def stop(self) -> None:
        engine, self._engine = self._engine, None
        if engine is not None:
            try:
                engine.inputNode().removeTapOnBus_(0)
                engine.stop()
            except Exception:  # noqa: BLE001
                logger.debug("listen: microphone stop failed", exc_info=True)


def convert_buffer(converter, buffer, source, target) -> bytes:
    """One AVAudioPCMBuffer in ``source`` format as 16 kHz mono 16-bit bytes
    (``target``), through ``converter``. Separate so a test can feed a
    synthetic buffer (no microphone)."""
    import AVFoundation as av

    frames = int(buffer.frameLength())
    if frames <= 0:
        return b""
    ratio = target.sampleRate() / source.sampleRate()
    out = av.AVAudioPCMBuffer.alloc().initWithPCMFormat_frameCapacity_(target, int(frames * ratio) + 32)
    fed = [False]

    def give(count, status):
        if fed[0]:
            return None, av.AVAudioConverterInputStatus_NoDataNow
        fed[0] = True
        return buffer, av.AVAudioConverterInputStatus_HaveData

    status, err = converter.convertToBuffer_error_withInputFromBlock_(out, None, give)
    n = int(out.frameLength())
    if n <= 0 or status == av.AVAudioConverterOutputStatus_Error:
        return b""
    return bytes(out.int16ChannelData()[0].as_buffer(n))


# ---- the recogniser ---------------------------------------------------------------------


def why_stopped(kind: str | None, message: str | None = None, returncode: int | None = None) -> str:
    """The reason the speech engine stopped, as one plain line for the tab's
    "Can't listen" line: from the helper's last word (`done`'s error type and
    message), else from how its process ended."""
    message = _clean(message)[:160] if message else ""
    if kind == "model_loading":
        return "Apple's speech model is still downloading for this Mac; try again in a few minutes."
    if kind == "unavailable":
        return (message[0].upper() + message[1:] + ".") if message else \
            "Apple's speech model is not supported on this Mac or macOS version."
    if kind == "bad_request" and message:
        return message[0].upper() + message[1:] + "."
    if kind:
        return "The speech engine failed: %s." % message if message else "The speech engine failed."
    if returncode is not None and returncode < 0:
        # Killed by a signal with no last word: macOS ends a process that
        # touches a privacy-protected service it was refused.
        return ("macOS stopped the speech engine: allow Speech Recognition and the Microphone "
                "for Fused Render in System Settings → Privacy & Security.")
    if returncode:
        return "The speech engine quit unexpectedly (code %d)." % returncode
    return "The speech engine stopped."


class AppleRecognizer:
    """Apple's on-device SpeechAnalyzer through `fused-apple-ai listen`
    (ai/apple/helper/main.swift): PCM in on stdin, NDJSON text out. Calls
    ``on_segment(start_s, end_s, text, final)`` and ``on_state(state,
    detail)`` ("ready" | "installing" | "error" | "done") from its reader
    thread. Text only ever comes back; nothing is stored here."""

    def __init__(self, on_segment, on_state, locale: str | None = None):
        self._on_segment, self._on_state, self._locale = on_segment, on_state, locale
        self._proc: subprocess.Popen | None = None
        self._lock = threading.Lock()
        self._killed = False

    @staticmethod
    def problem() -> str | None:
        """Why Apple's recogniser cannot run here as it is, or None. Pure."""
        from fused_render.ai.apple import host

        why = host.platform_problem()
        if why:
            return "Transcribing on this Mac needs macOS 26 on Apple silicon."
        if host.helper_on_disk() is None:   # looked for, never built, here
            return "The speech engine is missing from this copy of the app."
        return None

    def start(self) -> None:
        from fused_render.ai.apple import host

        request = json.dumps({"locale": self._locale} if self._locale else {})
        self._proc = subprocess.Popen([host._binary(), "listen", request], stdin=subprocess.PIPE,
                                      stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        self._reader = threading.Thread(target=self._read, name="listen-stt", daemon=True)
        self._reader.start()

    def wait(self, timeout: float) -> None:
        """After `close`: until the helper said its last line and exited (at
        most ``timeout`` seconds)."""
        reader = getattr(self, "_reader", None)
        if reader is not None and reader is not threading.current_thread():
            reader.join(max(0.0, timeout))

    def _read(self) -> None:
        proc = self._proc
        ended = False
        for raw in proc.stdout:
            try:
                f = json.loads(raw)
            except ValueError:
                continue
            kind = f.get("type")
            if kind == "segment":
                self._on_segment(float(f.get("start") or 0), float(f.get("end") or 0),
                                 str(f.get("text") or ""), bool(f.get("final")))
            elif kind == "ready":
                self._on_state("ready", None)
            elif kind == "assets":
                self._on_state("installing", None)
            elif kind == "done":
                ended = True
                err = f.get("error") if isinstance(f.get("error"), dict) else {}
                if f.get("ok"):
                    self._on_state("done", None)
                else:
                    self._on_state("error", why_stopped(str(err.get("type") or "ai_error"), err.get("message")))
        code = proc.wait()
        if not ended and not self._killed:
            # Killed or crashed with no last word (macOS refusing a
            # permission kills the process): the session must not sit on
            # "Listening" hearing nothing, and says why it can tell.
            self._on_state("error", why_stopped(None, None, code))

    def write(self, pcm: bytes) -> None:
        with self._lock:
            proc = self._proc
            if proc is None or proc.stdin is None:
                return
            try:
                proc.stdin.write(pcm)
                proc.stdin.flush()
            except (BrokenPipeError, ValueError, OSError):
                self._proc = None

    def close(self) -> None:
        """End of audio: the helper finalizes what it heard, then exits."""
        with self._lock:
            proc, self._proc = self._proc, None
        if proc is None:
            return
        try:
            proc.stdin.close()
        except OSError:
            pass

        def reap():
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.terminate()

        threading.Thread(target=reap, name="listen-stt-reap", daemon=True).start()

    def kill(self) -> None:
        """Stop now, finalizing nothing (the preference went off)."""
        self._killed = True
        with self._lock:
            proc, self._proc = self._proc, None
        if proc is None:
            return
        try:
            proc.kill()
        except OSError:
            pass


#: Tests only, not a setting: "local" uses the second engine on a machine
#: that could run Apple's.
ENGINE_ENV = "FUSED_RENDER_LISTEN_ENGINE"


#: The status line, once per app run, on a Mac that should have Apple's engine
#: but has no helper for it.
FALLBACK_LINE = "Using the app's own speech engine"
#: ``missing``: this Mac's helper is not there and could not be built, known
#: for the rest of the run (a build is up to 10 minutes: tried once).
_HELPER: dict = {"missing": False}
_HELPER_LOCK = threading.Lock()


class _AppleOrLocal:
    """A Mac Apple's engine runs on, without its helper on disk: `start`
    builds it (a source checkout with Xcode, as ever) and, when there is
    none to be had, uses the local engine and says so once."""

    def __init__(self, on_segment, on_state, locale: str | None = None):
        self._args = (on_segment, on_state, locale)
        self._rec = None
        self._killed = False

    def start(self) -> None:
        from fused_render.ai.apple import host
        from fused_render.browser_listen_local import LocalRecognizer

        with _HELPER_LOCK:
            tell = False
            if not _HELPER["missing"] and host.helper_path() is None:
                _HELPER["missing"] = tell = True
        if self._killed:
            return
        if _HELPER["missing"] and LocalRecognizer.problem():
            self._args[1]("error", LocalRecognizer.problem())
            return
        if tell:
            logger.warning("listen: no Apple speech helper here; using the local engine")
            self._args[1]("installing", FALLBACK_LINE)
        self._rec = (LocalRecognizer if _HELPER["missing"] else AppleRecognizer)(*self._args)
        self._rec.start()
        if self._killed:
            self._rec.kill()

    def write(self, pcm: bytes) -> None:
        if self._rec is not None:
            self._rec.write(pcm)

    def wait(self, timeout: float) -> None:
        if self._rec is not None:
            self._rec.wait(timeout)

    def close(self) -> None:
        if self._rec is not None:
            self._rec.close()
        else:
            self._killed = True

    def kill(self) -> None:
        self._killed = True
        if self._rec is not None:
            self._rec.kill()


def _recognizer_class():
    """Apple's recogniser where it can run, else the local one (D1811). Pure."""
    from fused_render.ai.apple import host
    from fused_render.browser_listen_local import LocalRecognizer

    if os.environ.get(ENGINE_ENV) == "local" or host.platform_problem():
        return LocalRecognizer
    if AppleRecognizer.problem() is None:
        return AppleRecognizer
    return LocalRecognizer if _HELPER["missing"] else _AppleOrLocal


def recognizer(on_segment, on_state, locale: str | None = None):
    """The recogniser for this machine."""
    return _recognizer_class()(on_segment, on_state, locale)


def recognizer_problem() -> str | None:
    """CAN A RECOGNISER RUN ON THIS MACHINE: None, or why not in one line. The
    one answer (a tab host's `listen` capability asks it on every hello), so
    PURE: platform facts and file checks, no process, build, install, network
    or write, any thread. What is missing is fetched or built by `start`."""
    from fused_render import browser_listen_local
    from fused_render.ai.apple import host

    cls = _recognizer_class()
    if cls is AppleRecognizer:
        return None
    if cls is _AppleOrLocal and host.helper_buildable():
        return None
    return browser_listen_local.problem()


recognizer.problem = recognizer_problem


#: Swapped by tests (a stub recogniser, a wav-fed microphone).
FACTORIES = {"recognizer": recognizer, "tab": TabSource, "mic": MicSource}


def _spawn_end(fn) -> None:
    threading.Thread(target=fn, name="listen-end", daemon=True).start()


#: Runs the end's second half (`Session._finish`); tests make it synchronous.
END_SPAWN = _spawn_end


def _end_recognizer(rec) -> None:
    """Now, finalizing nothing."""
    if rec is None:
        return
    try:
        (getattr(rec, "kill", None) or rec.close)()
    except Exception:  # noqa: BLE001
        logger.debug("listen: a recogniser did not close", exc_info=True)


# ---- one tab's listening ----------------------------------------------------------------


class Session:
    """The switch of one browser tab while it is on (module docstring)."""

    def __init__(self, owner, vid: str, url: str, profile: str | None, by: str):
        from fused_render.shell import browser_sites

        self.owner, self.vid, self.url, self.profile, self.by = owner, vid, url, profile, by
        self.site = browser_sites.site_key(url) or "page"
        self.started = time.time()
        self.state, self.detail = STARTING, None
        self.segments: deque = deque(maxlen=MAX_SEGMENTS)
        self.partial: dict = {}
        self.next_id = 1
        self.file: str | None = None
        self._lock = threading.RLock()
        #: Held while a line is taken AND written, and (before `_lock`) when
        #: the end shuts the door: no write is left under way behind it.
        self._file_lock = threading.RLock()
        self._sources: list = []
        self._recs: dict = {}
        self._clock0: dict = {}
        self._closed = False
        #: Closed because listening is no longer allowed: not a word more
        #: is kept, not even the recognisers' last lines.
        self._hard = False
        #: The end is complete (`_finish`): no line is taken after it.
        self._over = False
        #: The channels whose unfinished words the end wrote (`_flush_partial`):
        #: their recogniser's final arriving later would repeat those words.
        self._sealed: set = set()
        self._screen = ScreenWatch()
        self.screen = {"samples": 0, "cost_ms": 0.0, "tainted": False, "markers": 0}
        #: The call's layout from the page's adapter (D1800): how many
        #: participant tiles, whether someone presents (None: no signal).
        self.layout = {"tiles": None, "presenting": None}
        #: The live view's numbers (D1786): each channel's loudest level
        #: since the last tick, when it was last voiced, the capture's counts.
        self._level = {WHO_TAB: 0.0, WHO_MIC: 0.0}
        self._voiced_at = {WHO_TAB: None, WHO_MIC: None}
        self._tab_info: dict = {}
        #: The call's own captions (D1787): when audio last gave "Others"
        #: words, when captions last did, the last speaker they named.
        self._audio_text_at = 0.0
        self._captions_at = 0.0
        self._speaker: tuple = ("", 0.0)
        #: Who speaks, from the page's adapter (D1787): (t, [names]) changes,
        #: the names speaking now, the person's own name.
        self._timeline: deque = deque(maxlen=4000)
        self._speaking: list = []
        self._me = ""
        self._has_speakers = speaker_js(self.site) is not None
        #: Voice signatures (D1798): the last RING_S of the "Others" audio
        #: the recogniser got, as (sample offset, arrival time, pcm), and
        #: this call's voices (browser_voices.Voices, made at first use).
        self._ring: deque = deque()
        self._ring_n = 0
        self._ring_bytes = 0
        self._voices = None
        self.you_muted = False
        self._live_sent = None
        #: The call ending on its own page (D1792), and the chat bound to the
        #: tab when listening ended (read while the tab still exists).
        self._presence = CallPresence()
        self.chat = ""
        self.ended_at: float | None = None

    # -- running
    def start(self) -> None:
        rec_cls = FACTORIES["recognizer"]
        why = rec_cls.problem() if hasattr(rec_cls, "problem") else None
        if why:
            self._set(ERROR, why)
            return
        self._open(WHO_TAB)
        if self._closed:
            return   # turned off while the recogniser started (D1813)
        tab = FACTORIES["tab"](self.owner, self.vid, self.site, lambda pcm: self._feed(WHO_TAB, pcm),
                               self._left, self._on_tab_info)
        self._sources.append(tab)
        tab.on_frame = self._frame
        tab.start()
        if self._closed:
            tab.stop()   # `close` may have looked before it was there
            return
        tell_others_on_call(self)
        self._start_mic()
        threading.Thread(target=self._live_loop, name="listen-live", daemon=True).start()

    def _open(self, who: str) -> bool:
        """Start ``who``'s recogniser; False when the session is no longer
        for it (closed, or failed on the other channel)."""
        rec = FACTORIES["recognizer"](
            lambda s, e, text, final: self._segment(who, s, e, text, final),
            lambda st, detail: self._rec_state(who, st, detail))
        with self._lock:
            if self._dead():
                return False
            self._recs[who] = rec
        self._clock0[who] = time.time()
        rec.start()
        if self._dead():   # it ended while the recogniser started
            _end_recognizer(rec)
            return False
        return True

    def _dead(self) -> bool:
        return self._closed or self.state == ERROR

    def _start_mic(self) -> None:
        """The person's microphone, after macOS's own yes (asked once, by the
        app, when macOS has not decided; `browser_media_access`)."""
        from fused_render import browser_media_access as media

        theirs = getattr(self.owner, "mic_source", None)
        if theirs is not None and FACTORIES["mic"] is MicSource:
            # Captured where the person is, by their own browser, which asks
            # them itself (D1813); this process never opens a microphone there.
            mic = theirs(self.vid, lambda pcm: self._feed(WHO_MIC, pcm), lambda: self._open(WHO_MIC), self._mic_lost)
            self._sources.append(mic)
            mic.start()
            if self._dead():
                mic.stop()
            return

        def go() -> None:
            if self._dead():
                return
            try:
                if not self._open(WHO_MIC):
                    return
                mic = FACTORIES["mic"](lambda pcm: self._feed(WHO_MIC, pcm))
                mic.start()
                self._sources.append(mic)
                if self._dead() or WHO_MIC not in self._recs:
                    self._stop_mic()   # it ended, or its recogniser did, meanwhile
            except Exception:  # noqa: BLE001 — the tab's side still listens
                logger.info("listen: the microphone did not start")
                rec = self._recs.pop(WHO_MIC, None)
                if rec is not None:
                    try:
                        rec.close()
                    except Exception:  # noqa: BLE001
                        pass
                self._note("Your microphone is not heard: it did not start.")

        if FACTORIES["mic"] is not MicSource:
            go()  # a test's microphone needs no permission
            return
        st = media.status("microphone")
        if st == "granted":
            go()
        elif st == "denied":
            self._note("Your microphone is not heard: allow it in System Settings → "
                       "Privacy & Security → Microphone.")
        else:
            self._set(STARTING, "Allow the microphone for Fused Render to include your voice.")
            media.ensure(["microphone"], lambda ok, refused: go() if ok else self._note(
                "Your microphone is not heard: allow it in System Settings → Privacy & Security → Microphone."))

    def _mic_lost(self, line: str) -> None:
        """The person's browser gives no microphone (any more): the tab's side
        goes on, and the tab says that only it is heard."""
        rec = self._recs.pop(WHO_MIC, None)
        if rec is not None:
            try:
                rec.close()
            except Exception:  # noqa: BLE001
                logger.debug("listen: the microphone's recogniser did not close", exc_info=True)
        self._note(line)

    def _feed(self, who: str, pcm: bytes) -> None:
        if self._closed:
            return
        if who == WHO_MIC and self.you_muted:
            return  # muted in the call: the person is not heard (D1786)
        level = rms(pcm)
        with self._lock:
            self._level[who] = max(self._level.get(who, 0.0), level)
            if level >= VOICED_RMS:
                self._voiced_at[who] = time.time()
        rec = self._recs.get(who)
        if rec is not None:
            if who == WHO_TAB:
                self._keep(pcm)
            rec.write(pcm)

    def _keep(self, pcm: bytes) -> None:
        """The "Others" audio the recogniser is given, kept RING_S in memory
        by its place in the recogniser's clock (D1798); never written."""
        with self._lock:
            if self._closed:   # close() emptied the ring: nothing is kept after it
                return
            self._ring.append((self._ring_n, time.time(), pcm))
            self._ring_n += len(pcm) // 2
            self._ring_bytes += len(pcm)
            while self._ring_bytes > RING_S * 2 * RATE and len(self._ring) > 1:
                self._ring_bytes -= len(self._ring.popleft()[2])

    def _audio_of(self, start_s: float, end_s: float) -> tuple:
        """(pcm, wall start, wall end) of the "Others" audio the recogniser
        heard over [start_s, end_s] of its clock; (b"", 0, 0) when gone."""
        a, b = int(max(0.0, start_s) * RATE), int(max(start_s, end_s) * RATE)
        parts, wa, wb = [], None, 0.0
        with self._lock:
            for off, at, pcm in self._ring:
                n = len(pcm) // 2
                if off + n <= a or off >= b:
                    continue
                lo, hi = max(a, off) - off, min(b, off + n) - off
                parts.append(pcm[2 * lo:2 * hi])
                # pieces are stamped when they arrive, i.e. at their end
                if wa is None:
                    wa = at - (n - lo) / RATE
                wb = at - (n - hi) / RATE
        return b"".join(parts), wa or 0.0, wb

    def _voices_path(self) -> str | None:
        """`<Profile>/calls/voices.json`, or None (no profile: memory only)."""
        from fused_render import browser_voices
        from fused_render.shell import browser_profiles

        row = browser_profiles.resolve(self.profile) if browser_profiles.enabled() else None
        return browser_voices.voices_path(row["path"]) if row and row.get("path") else None

    def _voices_of(self):
        """This call's voices, made at first use; None once the call closed
        (made under the lock with that check, so close() always sees and
        closes what it must)."""
        if self._voices is None:
            from fused_render import browser_voices

            try:
                path = self._voices_path()
            except Exception:  # noqa: BLE001 — no profile folder: memory only
                path = None
            with self._lock:
                if self._closed:
                    return None
                if self._voices is None:
                    self._voices = browser_voices.Voices(path, self.site, me=lambda: self._me)
        return self._voices

    def _single(self, a: float, b: float) -> str | None:
        """The one name the page marked speaking over all of [a, b] (wall
        time), or None: nobody, several (overlap is never learnt from), or
        marked for less than 80% of it."""
        if b <= a:
            return None
        with self._lock:
            items = list(self._timeline)
        names, covered = set(), 0.0
        for i, (t, ns) in enumerate(items):
            end = items[i + 1][0] if i + 1 < len(items) else max(b, t)
            lo, hi = max(a, t), min(b, end)
            if hi > lo and ns:
                names.update(ns)
                covered += hi - lo
        return next(iter(names)) if len(names) == 1 and covered >= 0.8 * (b - a) else None

    def _by_voice(self, start_s: float, end_s: float, name: str | None) -> str | None:
        """Voice signatures on a final "Others" line (D1798): the page names
        ONE person throughout -> their voice is learnt (unless it is surely
        someone else's: the page's name stays, nothing learnt); the page
        names no one -> the closest known voice, "Name (by voice)", else
        this call's "Speaker N"; else the page's word as it was."""
        from fused_render import browser_voices

        pcm, wa, wb = self._audio_of(start_s, end_s)
        if not pcm:
            return name
        voices = self._voices_of()
        if voices is None:
            return name
        if name and name != SOMEONE:
            if self._single(wa, wb) == name:
                voices.hear(name, pcm)
            return name
        got, how = voices.name_for(pcm)
        if how == "voice":
            return got + browser_voices.BY_VOICE
        return got or name

    def _on_tab_info(self, info: dict) -> None:
        """What the page's capture holds (counts only), each pull."""
        sending, live = info.get("sending") or 0, info.get("sending_live") or 0
        caps = info.get("caps")
        if isinstance(caps, list) and caps:
            self._captions(caps)
        spk = info.get("spk")
        if isinstance(spk, dict):
            self._on_speakers(spk)
        with self._lock:
            self._tab_info = {k: info.get(k) for k in ("taps", "remote", "els", "ctx", "cap")}
            self._tab_info["diag"] = summary(info)
            # Muted in the call: the page sends audio but none of its own
            # microphone tracks is live and enabled.
            self.you_muted = bool(sending) and not live
        # The call's own page says it ended (D1792): listening ends with it.
        if isinstance(spk, dict) and not self._closed and \
                self._presence.step(time.time(), spk.get("tiles"), info.get("remote"), sending):
            self._left("ended")

    def _on_speakers(self, spk: dict) -> None:
        """The page's word on who speaks (a timeline of changes) and who
        joined or left (lines "Sina joined", who "Call"), D1787."""
        def names(v) -> list:
            return [n for n in (clean_speaker_name(x) for x in (v if isinstance(v, list) else [])[:8]) if n]

        with self._lock:
            for row in (spk.get("tl") or [])[:400]:
                if isinstance(row, list) and len(row) >= 2 and _num(row[0]) is not None:
                    self._timeline.append((float(row[0]), names(row[1])))
            self._speaking = names(spk.get("now"))
            pres = spk.get("presenting")
            self.layout = {"tiles": int(spk["tiles"]) if _num(spk.get("tiles")) is not None else None,
                           "presenting": pres if isinstance(pres, bool) else None}
            me = clean_speaker_name(spk.get("me"))
            if me:
                self._me = me
        if self._closed or self._hard:
            return
        for kind, verb in (("joined", "joined"), ("left", "left")):
            for row in (spk.get(kind) or [])[:50]:
                if not (isinstance(row, list) and len(row) == 2 and _num(row[0]) is not None):
                    continue
                name = clean_speaker_name(row[1])
                if name:
                    self._add({"t": round(float(row[0]), 2), "who": WHO_CALL, "text": "%s %s" % (name, verb),
                               "final": True, "event": kind, "speaker": name}, WHO_CALL)

    def _who_spoke(self, a: float, b: float) -> str | None:
        """The name for an "Others" line heard over [a, b] (epoch seconds):
        whoever the page marked speaking for most of it; else the captions'
        last speaker; else "Someone" once the page has named anyone; else None."""
        now = time.time()
        if b > now + 1 or now - b > 8:   # the audio clock drifted: the line just ended
            dur = max(0.5, b - a)
            b = now - 0.5
            a = b - dur
        with self._lock:
            name = dominant(self._timeline, a, b)
            cap, at = self._speaker
        if name:
            return name
        if cap and now - at < SPEAKER_S:
            return cap
        # "Someone" only once the page has named a speaker in this call: an
        # adapter that finds nothing on the page leaves the plain "Others".
        with self._lock:
            told = any(names for _, names in self._timeline)
        return SOMEONE if self._has_speakers and told else None

    def _captions(self, events: list) -> None:
        """Lines from the call's own captions (D1787): while the audio gives
        "Others" words they only name the speaker; while it is silent they
        ARE the transcript ("Others", the speaker's name, source captions)."""
        if self._dead() or self._hard:
            return
        for ev in events[:100]:
            if not isinstance(ev, dict):
                continue
            text, who = _clean(ev.get("text")), clean_speaker_name(ev.get("who"))
            if not text:
                continue
            now = time.time()
            with self._lock:
                if who:
                    self._speaker = (who, now)
                audio = now - self._audio_text_at < CAPTIONS_YIELD_S
            if audio:
                continue
            seg = {"t": round(now, 2), "who": WHO_TAB, "text": text, "final": ev.get("final") is True, "source": "captions"}
            if who:
                seg["speaker"] = who
            with self._lock:
                self._captions_at = now
            self._add(seg, "captions")

    # -- the live view (D1786) -------------------------------------------------------
    #: How often the live view hears from this session.
    LIVE_S = 0.25

    def live(self) -> dict:
        """The live view's picture of this tab: both channels' levels (0..1,
        loudest since the last call), whether each was ever voiced, the last
        lines (finals, then the words being heard now), the capture's counts."""
        with self._lock:
            levels = {who: meter(self._level.get(who, 0.0)) for who in (WHO_TAB, WHO_MIC)}
            self._level = {WHO_TAB: 0.0, WHO_MIC: 0.0}
            finals = [dict(s) for s in list(self.segments) if s["who"] != WHO_CALL][-3:]
            partial = sorted((dict(p) for p in self.partial.values()), key=lambda p: p["t"])
            heard = {who: self._voiced_at[who] is not None for who in (WHO_TAB, WHO_MIC)}
            info = dict(self._tab_info)
            muted = self.you_muted
            used = time.time() - self._captions_at < CAPTIONS_USED_S
            speaking = self._speaking[0] if self._speaking else None
        lines = [dict({"who": s["who"], "text": s["text"][:200], "final": bool(s["final"])},
                      **({"speaker": s["speaker"]} if s.get("speaker") else {}))
                 for s in (finals + partial) if s["who"] != WHO_CALL][-3:]
        cap = info.get("cap") if info.get("cap") in ("none", "off", "on", "lines") else "none"
        return {"others": levels[WHO_TAB], "you": 0.0 if muted else levels[WHO_MIC],
                "heard_others": heard[WHO_TAB], "heard_you": heard[WHO_MIC],
                "you_muted": muted, "you_on": WHO_MIC in self._recs, "sources": info.get("taps") or 0,
                "since": self.started, "lines": lines, "captions": "used" if used else cap, "speaking": speaking,
                "diag": dict(info.get("diag") or {"streams": 0, "arriving": None, "captured": False, "way": ""},
                             voices=self._voices.known() if self._voices is not None else 0)}

    def _live_loop(self) -> None:
        while not self._closed:
            time.sleep(self.LIVE_S)
            if self._closed or self.state == OFF:
                return
            try:
                pic = self.live()
                key = json.dumps(pic, sort_keys=True)
                if key != self._live_sent:
                    self._live_sent = key
                    self._tell_live(pic)
            except Exception:  # noqa: BLE001 — the view is a nicety, listening goes on
                logger.debug("listen: live step failed", exc_info=True)

    def _tell_live(self, pic: dict) -> None:
        from fused_render import browser_policy as bp

        event = bp.listen_live_event(self.vid, pic)
        owner = self.owner
        try:
            from fused_render import browser_engine

            browser_engine.post(owner, lambda: owner.enabled and owner.has_view(self.vid) and owner._emit(event))
        except Exception:  # noqa: BLE001 — no AppKit (tests)
            pass

    #: `TabSource`'s word for why the tab is no longer the call -> the end's reason.
    LEFT_REASONS = {"closed": "closed", "moved": "left the page", "call": "left the call", "ended": "call ended"}

    def _left(self, why: str) -> None:
        stop(self.owner, self.vid, self.LEFT_REASONS.get(why, why))

    def _rec_state(self, who: str, st: str, detail) -> None:
        if self._closed:
            return
        if st == "ready" and self.state == STARTING:
            self._set(LISTENING, self.detail if self.detail and "microphone" in self.detail else None, starting=True)
        elif st == "installing" and self.state != LISTENING:
            # (one side already listening stays so while the other gets ready)
            line = detail or "Getting Apple's speech model for this Mac (once)…"
            if (self.state, self.detail) != (STARTING, line):   # both channels say it
                self._set(STARTING, line, starting=True)
        elif st == "error":
            logger.info("listen: the recogniser failed for %s", who)
            if who == WHO_MIC and self.state == LISTENING:
                # The call's side still works: only your voice goes unheard.
                # The microphone is let go: never open with nothing transcribing it.
                _end_recognizer(self._recs.pop(WHO_MIC, None))
                self._stop_mic()
                self._note("Your microphone is off: %s" % (_clean(detail)[:160] if detail else
                                                           "its speech engine stopped."))
            else:
                why = _clean(detail)[:200] if detail else "The speech engine failed."
                self._fail("%s Turn Listen off and on to retry." % why)

    def _fail(self, line: str) -> None:
        """Can't listen: the whole session, not one channel, and for good (the
        first reason stays, `_set`). The words being heard are written, then
        nothing more is, and the microphone is let go; the tab's source stays,
        for it is what sees the tab leave the call and takes the line down."""
        self._set(ERROR, line)
        self._flush_partial()
        with self._lock:
            recs, self._recs = list(self._recs.values()), {}
            self._ring.clear()
            self._ring_bytes = 0
        for rec in recs:
            _end_recognizer(rec)
        self._stop_mic()

    def _stop_mic(self) -> None:
        for src in self._sources[1:]:   # the first is the tab's
            try:
                src.stop()
            except Exception:  # noqa: BLE001
                logger.debug("listen: a source did not stop", exc_info=True)

    def _note(self, line: str) -> None:
        with self._lock:
            if self.state == ERROR:
                return
            self.detail = line
        self._tell()

    # -- segments
    # -- the shared screen (D1783)
    def _frame(self, frame: bytes, info: dict) -> None:
        if self._closed:
            return
        tainted = bool(info.get("tainted"))
        if tainted and not self.screen["tainted"]:
            logger.info("listen: tab %s video frames are cross-origin; screen changes not watched", self.vid)
        self.screen.update(samples=int(info.get("samples") or 0),
                           cost_ms=round(float(info.get("cost") or 0), 2), tainted=tainted)
        if not frame:
            return
        at = self._screen.feed(frame, time.time())
        if at is not None:
            self.screen_changed(at)

    def _put(self, seg: dict) -> bool:
        """Take and write one line of the app's own (the shared screen), as
        one step like the spoken ones; False once the session is over for it."""
        with self._file_lock:
            with self._lock:
                if self._dead() or self._hard:
                    return False
                seg["id"] = self.next_id
                self.next_id += 1
                self.segments.append(seg)
            self._write(seg)
        return True

    def screen_changed(self, t: float) -> None:
        """One "[screen changed HH:MM:SS]" line in the transcript."""
        stamp = time.strftime("%H:%M:%S", time.localtime(t))
        seg = {"t": round(t, 2), "who": "Screen", "text": "[screen changed %s]" % stamp,
               "final": True, "kind": "screen"}
        if not self._put(seg):
            return
        with self._lock:
            self.screen["markers"] += 1
            layout = dict(self.layout)
        _publish({"type": "screen", "tab": self.key(), "site": self.site, "segment": dict(seg), "layout": layout})

    def screen_read(self, text: str, t: float | None = None) -> dict | None:
        """One "Screen: …" line (what the shared screen shows, read once by
        `browser_call_screen`, D1800) in the transcript and the file; None
        once the session is closed."""
        text = _clean(text)[:600]
        if not text:
            return None
        seg = {"t": round(t if t is not None else time.time(), 2), "who": "Screen", "text": text,
               "final": True, "kind": "screen-read"}
        if not self._put(seg):
            return None
        _publish({"type": "screen-read", "tab": self.key(), "site": self.site, "segment": dict(seg)})
        return seg

    def _segment(self, who: str, start_s: float, end_s: float, text: str, final: bool) -> None:
        text = _clean(text)
        if not text or self._hard or self._closed and not final:
            return
        if self._closed and not enabled():
            return   # a last line after the preference went off is not kept
        t = self._clock0.get(who, self.started) + max(0.0, start_s)
        seg = {"t": round(t, 2), "who": who, "text": text, "final": final}
        if who == WHO_TAB:
            with self._lock:
                self._audio_text_at = time.time()
                self.partial.pop("captions", None)
            name = self._who_spoke(t, self._clock0.get(who, self.started) + max(start_s, end_s))
            if final:
                try:
                    name = self._by_voice(start_s, end_s, name)
                except Exception:  # noqa: BLE001 — a voice is a nicety; the line stays
                    logger.debug("listen: the voice step failed", exc_info=True)
            if name:
                seg["speaker"] = name   # the page named who speaks (D1787)
        self._add(seg, who)

    def _add(self, seg: dict, key: str) -> None:
        if seg["final"]:
            with self._file_lock:
                taken, promote = self._take(seg, key)
                if taken:
                    self._write(seg)
        else:
            taken, promote = self._take(seg, key)
        if not taken:
            return
        if promote:
            # Words before the recogniser said ready: it is listening, and
            # the bar and the live view are told so (never a silent switch).
            self._set(LISTENING, self.detail if self.detail and "microphone" in self.detail else None, starting=True)
        _publish({"type": "segment", "tab": self.key(), "site": self.site, "segment": dict(seg)})

    def _take(self, seg: dict, key: str) -> tuple:
        """(is this line taken, does it show that the tab is listening)."""
        who, final = seg["who"], seg["final"]
        with self._lock:
            promote = self.state == STARTING
            if self._over or self._hard or key in self._sealed:
                return False, False   # ended, or the end already wrote this channel's words
            if self.state == ERROR:
                return False, False   # "Can't listen" is final: captions too
            if not final:
                self.partial[key] = seg
            else:
                self.partial.pop(key, None)
                if who == WHO_MIC and self._echo(seg):
                    return False, False
                seg["id"] = self.next_id
                self.next_id += 1
                self.segments.append(seg)
        return True, promote

    def _echo(self, seg: dict) -> bool:
        for other in reversed(self.segments):
            if seg["t"] - other["t"] > ECHO_WINDOW_S * 3:
                break
            if (other["who"] == WHO_TAB and abs(other["t"] - seg["t"]) <= ECHO_WINDOW_S
                    and difflib.SequenceMatcher(None, other["text"].lower(), seg["text"].lower()).ratio() >= ECHO_RATIO):
                return True
        return False

    def _write(self, seg: dict) -> None:
        """One final line into the person's transcript file."""
        try:
            path = self.file or self._file_path()
            fresh = not os.path.exists(path)
            if fresh:
                os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "a", encoding="utf-8") as fh:
                if fresh:
                    fh.write("# Call on %s, %s\n\n" % (self.site, time.strftime("%Y-%m-%d %H:%M", time.localtime(self.started))))
                stamp = time.strftime("%H:%M:%S", time.localtime(seg["t"]))
                if seg.get("kind") == "screen":
                    fh.write("- %s _screen changed_\n" % stamp)
                elif seg.get("event"):
                    fh.write("- %s _%s_\n" % (stamp, seg["text"].replace("\n", " ")))
                else:
                    fh.write("- %s **%s:** %s\n" % (stamp, seg.get("speaker") or seg["who"], seg["text"].replace("\n", " ")))
            self.file = path
        except OSError:
            logger.info("listen: the transcript file could not be written")

    def _file_path(self) -> str:
        from fused_render.shell import browser_profiles

        row = browser_profiles.resolve(self.profile) if browser_profiles.enabled() else None
        base = row["path"] if row and row.get("path") else browser_profiles.browser_dir()
        day = time.strftime("%Y-%m-%d", time.localtime(self.started))
        name = "%s-%s.md" % (day, re.sub(r"[^a-z0-9._-]+", "-", self.site.lower()).strip("-") or "page")
        return os.path.join(base, "calls", name)

    # -- state
    def key(self) -> str:
        return self.vid

    def _set(self, state: str, detail, starting: bool = False) -> None:
        """``starting``: only while the state still is STARTING, checked here
        as one step (the two channels report from threads of their own)."""
        with self._lock:
            if starting and self.state != STARTING:
                return
            if self._closed and state != OFF:
                return
            if self.state == ERROR and state != OFF:
                return   # a failure is never painted over, nor its reason
            self.state, self.detail = state, detail
        logger.info("listen: tab %s %s", self.vid, state)
        self._tell()
        _publish({"type": "state", "tab": self.key(), "site": self.site, "state": state})

    def _tell(self) -> None:
        from fused_render import browser_policy as bp

        event = bp.listen_event(self.vid, self.state, self.detail, self.site)
        owner = self.owner
        try:
            from fused_render import browser_engine

            browser_engine.post(owner, lambda: owner.enabled and owner.has_view(self.vid) and owner._emit(event))
        except Exception:  # noqa: BLE001 — no AppKit (tests): nothing to tell
            pass

    def close(self, reason: str, hard: bool = False) -> None:
        """THE ONE END PATH (D1792): every way listening ends comes here —
        Stop in the bar or the panel, the chat's tool, the tab closing,
        leaving the site or the call page, the call ending on its page, a
        preference going off (``hard``). The sources stop at once and the
        bar says Off; then `_finish` (off the caller's thread) lets the
        recognisers finalize their last lines into the file, writes what was
        still being heard as a last line, and publishes the OFF event with
        the ended call's facts (`ended_facts`) for the call's chat line and
        notes. With ``hard`` the recognisers are killed and nothing more is
        kept, not even the words being heard."""
        with self._file_lock, self._lock:
            if self._closed:
                return
            self._closed = True
            self._hard = hard
            self.ended_at = time.time()
        for src in self._sources:
            try:
                src.stop()
            except Exception:  # noqa: BLE001
                logger.debug("listen: a source did not stop", exc_info=True)
        # Closing the recognisers' input makes them finalize: their last lines
        # still land in the file (the session is closed for everything else).
        for rec in self._recs.values():
            try:
                ((hard and getattr(rec, "kill", None)) or rec.close)()
            except Exception:  # noqa: BLE001
                logger.debug("listen: a recogniser did not close", exc_info=True)
        with self._lock:
            self.state, self.detail = OFF, None
            if hard:
                self.partial.clear()
            self._ring.clear()
            self._ring_bytes = 0
            voices = self._voices
        if voices is not None:
            voices.close()   # this call's voices leave memory (D1798)
        # The tab's chat NOW, while a closing tab still has its view (after
        # the capture stopped: this may wait for the main thread).
        try:
            st = _main(lambda: self.owner.view_state(self.vid))
            self.chat = str((st or {}).get("chat") or "")
        except Exception:  # noqa: BLE001 — no main thread (tests), a gone window
            self.chat = ""
        logger.info("listen: tab %s off (%s)", self.vid, reason)
        self._tell()
        if hard:
            self._finish(reason)
        else:
            with _LOCK:
                if self not in _ENDING:
                    _ENDING.append(self)   # still reachable while its last lines come in
            END_SPAWN(lambda: self._finish(reason))

    def cut(self) -> None:
        """Listening is no longer allowed while this one was still ending: its
        recognisers are killed and nothing more is kept."""
        with self._file_lock, self._lock:
            self._hard = True
            self.partial.clear()
        for rec in list(self._recs.values()):
            _end_recognizer(rec)

    def _finish(self, reason: str) -> None:
        """The end's second half: the file complete, then the OFF event. The
        last lines are of sound heard before the end; once this is through no
        line is taken, whatever a recogniser still says."""
        try:
            self._complete()
        finally:
            with self._file_lock, self._lock:
                self._over = True
                self.partial.clear()
            with _LOCK:
                if self in _ENDING:
                    _ENDING.remove(self)
        _publish(dict({"type": "state", "tab": self.key(), "site": self.site, "state": OFF},
                      **self.ended_facts(reason, self._hard)))

    def _complete(self) -> None:
        if not self._hard:
            deadline = time.time() + FLUSH_S
            for rec in list(self._recs.values()):
                wait = getattr(rec, "wait", None)
                if wait is None:
                    continue
                try:
                    wait(max(0.0, deadline - time.time()))
                except Exception:  # noqa: BLE001
                    logger.debug("listen: a recogniser did not finish", exc_info=True)
            if not enabled():
                # The preference went off while the last lines came in: the
                # rest is dropped and nothing is sent anywhere (BT-26).
                self._hard = True
                for rec in list(self._recs.values()):
                    try:
                        (getattr(rec, "kill", None) or rec.close)()
                    except Exception:  # noqa: BLE001
                        pass
            else:
                self._flush_partial()

    def _flush_partial(self) -> None:
        """Words still being heard when listening ended (the recogniser never
        made them final): written as the call's last lines. Their channels
        take no later line (`_sealed`): a late final would repeat them."""
        with self._lock:
            self._sealed = set(self.partial)
            left = sorted((dict(p) for p in self.partial.values()), key=lambda p: p["t"])
            self.partial.clear()
        for seg in left:
            seg["final"] = True
            with self._file_lock:
                with self._lock:
                    if self._hard:
                        return
                    if seg.get("who") == WHO_MIC and self._echo(seg):
                        continue   # the call's own words heard through the speakers
                    seg["id"] = self.next_id
                    self.next_id += 1
                    self.segments.append(seg)
                self._write(seg)

    def ended_facts(self, reason: str, hard: bool) -> dict:
        """What the OFF event carries for the meeting notes (D1792): why it
        ended, whether listening was no longer allowed (``hard``: nothing is
        sent then), the transcript file, its first and last final lines'
        times, how many, and the speakers the call's captions named."""
        with self._lock:
            spoken = [s for s in self.segments if s.get("who") in (WHO_TAB, WHO_MIC)]
            me = getattr(self, "_me", "") or ""
            speakers = []
            # Names the call gave: who spoke, and who joined (D1787).
            for s in self.segments:
                name = s.get("speaker")
                if s.get("who") == WHO_MIC or (s.get("who") == WHO_CALL and s.get("event") != "joined"):
                    continue
                # Names only (D1798): "Ada (by voice)" is Ada; a call's
                # "Speaker 2" names no one.
                if name and name.endswith(" (by voice)"):
                    name = name[: -len(" (by voice)")]
                if (name and not is_control_label(name) and name not in ("Someone", me)
                        and name not in speakers and not re.match(r"Speaker \d+$", name)):
                    speakers.append(name)
        return {"reason": reason, "hard": bool(hard), "file": self.file, "since": self.started,
                "ended": getattr(self, "ended_at", None) or time.time(), "chat": getattr(self, "chat", ""),
                "profile": self.profile, "lines": len(spoken),
                # Earliest and latest, not first and last appended: the
                # channels' lines (and the end's flushed ones) arrive out of order.
                "first_t": min(s["t"] for s in spoken) if spoken else None,
                "last_t": max(s["t"] for s in spoken) if spoken else None,
                "speakers": speakers[:20]}

    def snapshot(self) -> dict:
        with self._lock:
            return {"state": self.state, "detail": self.detail, "site": self.site,
                    "since": self.started, "lines": len(self.segments), "file": self.file,
                    "screen": dict(self.screen)}


# ---- the module's API -------------------------------------------------------------------

_SESSIONS: dict = {}  # (id(owner), vid) -> Session
#: Sessions switched off whose last lines still come in (`Session._finish`):
#: the preference going off reaches these too.
_ENDING: list = []
_LOCK = threading.Lock()
_SUBSCRIBERS: list = []


def subscribe(fn):
    """``fn(event)`` for every live event, on the thread that made it:
    {"type": "segment", "tab", "site", "segment": {id?, t, who, text, final}}
    or {"type": "state", "tab", "site", "state"}. Returns the unsubscribe.
    For later steps (suggestion pills, D1781); the model never gets these."""
    _SUBSCRIBERS.append(fn)
    return lambda: _SUBSCRIBERS.remove(fn) if fn in _SUBSCRIBERS else None


def _publish(event: dict) -> None:
    for fn in list(_SUBSCRIBERS):
        try:
            fn(event)
        except Exception:  # noqa: BLE001 — a listener never breaks listening
            logger.debug("listen: a subscriber failed", exc_info=True)


def tab_listening(vid: str) -> bool:
    """Is view ``vid``'s switch on (starting or listening) in any window? The
    call pills' privacy gate (D1782)."""
    with _LOCK:
        sessions = [s for (_oid, v), s in _SESSIONS.items() if v == vid]
    return any(s.state in (STARTING, LISTENING) and not s._closed for s in sessions)


def live_calls() -> list:
    """`[{file, tab, chat, site}]` of the tabs listening now (`calls_list`,
    D1794): paths and ids only."""
    from fused_render import browser_call_chat

    with _LOCK:
        sessions = list(_SESSIONS.values())
    out = []
    for s in sessions:
        if s._closed or not s.file:
            continue
        # The tab's binding now (a sync may have moved it), else the last seen.
        out.append({"file": s.file, "tab": s.vid, "site": s.site, "chat": browser_call_chat.tab_chat(s.vid)})
    return out


def note_line(vid: str, text: str) -> None:
    """One app line ("Answered for you: …", D1793) into the transcript file
    of view ``vid``'s call while it listens; nothing otherwise."""
    with _LOCK:
        sessions = [s for (_oid, v), s in _SESSIONS.items() if v == vid]
    for s in sessions:
        with s._file_lock:
            if s._dead() or s._hard:
                continue
            s._write({"t": time.time(), "event": True, "text": " ".join(str(text or "").split())[:600]})


def _open_session(vid: str) -> Session | None:
    with _LOCK:
        sessions = [s for (_oid, v), s in _SESSIONS.items() if v == vid]
    return next((s for s in sessions if not s._closed), None)


def layout(vid: str) -> dict:
    """`{tiles, presenting}` of view ``vid``'s call from the page's adapter
    (D1800); both None when it does not listen or the site has no signal."""
    s = _open_session(vid)
    if s is None:
        return {"tiles": None, "presenting": None}
    with s._lock:
        return dict(s.layout)


def owner_of(vid: str):
    """The window whose view ``vid`` listens now, or None."""
    s = _open_session(vid)
    return s.owner if s is not None else None


def screen_line(vid: str, text: str, t: float | None = None) -> bool:
    """One "Screen: …" line (`Session.screen_read`) for view ``vid`` while
    it listens; False otherwise."""
    s = _open_session(vid)
    return bool(s is not None and s.screen_read(text, t))


def session_of(owner, vid: str) -> Session | None:
    with _LOCK:
        return _SESSIONS.get((id(owner), vid))


def start(owner, vid: str, by: str = "person") -> dict:
    """Turn the switch on for view ``vid`` of window ``owner``. Main thread
    (the bar's switch) or a server thread (the chat's tool, through
    `run_on_main`). Returns the tab's state; a refusal is ``{"error"}``."""
    if not enabled():
        return {"error": NOT_ENABLED}
    from fused_render import browser_policy as bp

    state = owner.view_state(vid)
    if state is None:
        return {"error": NO_TAB}
    url = state.get("url") or ""
    if not bp.is_web_url(url):
        return {"error": NO_PAGE}
    with _LOCK:
        held = _SESSIONS.get((id(owner), vid))
        if held is not None:
            return held.snapshot()
        entry = owner._views.get(vid)
        session = Session(owner, vid, url, getattr(entry, "profile", None), by)
        _SESSIONS[(id(owner), vid)] = session
    _ensure_watch()
    session._set(STARTING, None)
    try:
        # The call's suggestion pills hear its lines from now on (D1782),
        # its questions may be answered (D1791) and its end makes notes
        # (D1792); the window is remembered for their events.
        from fused_render import (browser_call_answers, browser_call_chat, browser_call_notes,
                                  browser_call_screen, browser_live_pills)

        browser_call_chat.remember_owner(owner, vid, state.get("chat"))
        browser_live_pills.ensure()
        browser_call_answers.ensure()
        browser_call_notes.ensure()
        browser_call_screen.ensure()   # what the shared screen shows (D1800)
    except Exception:  # noqa: BLE001 — none of them is needed to listen
        logger.debug("listen: call helpers not installed", exc_info=True)
    def go() -> None:
        try:
            session.start()
        except Exception:  # noqa: BLE001 — a broken start is an error line, not a crash
            logger.exception("listen: start failed")
            session._set(ERROR, "Listening could not start.")

    if getattr(owner, "starts_off_thread", False):
        # A recogniser's start may take seconds, and that thread carries every
        # Chrome-backed tab (D1813). The session stands already: Stop reaches it.
        threading.Thread(target=go, name="listen-start", daemon=True).start()
    else:
        go()
    return session.snapshot()


def stop(owner, vid: str, reason: str = "off") -> bool:
    """Turn the switch off (the person, the chat, the tab closing or leaving
    its site). Any thread."""
    with _LOCK:
        session = _SESSIONS.pop((id(owner), vid), None)
        if session is None:
            return False
        _ENDING.append(session)   # never out of reach of the switch going off
    session.close(reason)
    return True


def stop_all(reason: str = "off", hard: bool = False) -> int:
    """Every tab's switch off, in every window. Any thread. Returns how many."""
    with _LOCK:
        sessions = list(_SESSIONS.values())
        _SESSIONS.clear()
        ending = list(_ENDING) if hard else []
        if not hard:
            _ENDING.extend(sessions)
    for session in ending:
        session.cut()
    for session in sessions:
        try:
            session.close(reason, hard=hard)
        except Exception:  # noqa: BLE001 — the others still stop
            logger.debug("listen: a session did not close", exc_info=True)
    return len(sessions)


def stop_if_disabled() -> int:
    """The preference or Browser tabs is off: every session ends now, hard
    (SPEC BT-26: nothing records while it is off). Any thread."""
    if enabled():
        return 0
    return stop_all("preference off", hard=True)


#: How often the watchdog re-reads the preferences while a tab listens (a
#: write from another process, or one that missed the direct call).
WATCH_S = 1.0
_WATCH: dict = {"thread": None}


def _watch() -> None:
    while True:
        time.sleep(WATCH_S)
        with _LOCK:
            if not _SESSIONS and not _ENDING:
                _WATCH["thread"] = None
                return
        try:
            stop_if_disabled()
            # …and the call's pills, when their own switch went off (D1782).
            for name in ("fused_render.browser_live_pills", "fused_render.browser_call_answers",
                         "fused_render.browser_call_screen"):
                mod = sys.modules.get(name)
                if mod is not None:
                    mod.stop_if_disabled()   # …and the call's answers (D1791)
        except Exception:  # noqa: BLE001 — the watchdog never dies on one bad read
            logger.debug("listen: watchdog step failed", exc_info=True)


def _ensure_watch() -> None:
    with _LOCK:
        t = _WATCH["thread"]
        if t is not None and t.is_alive():
            return
        t = threading.Thread(target=_watch, name="listen-watch", daemon=True)
        _WATCH["thread"] = t
    t.start()


def view_closed(owner, vid: str) -> None:
    """The tab is closing (or its window): its switch goes off for good."""
    stop(owner, vid, "closed")


def transcript(owner, vid: str, since: int = 0) -> dict:
    """What the chat reads (`browser_transcript`): the final lines after id
    ``since`` and the words being heard now, while the switch is on. Off is a
    refusal: no text reaches the model then, nor while the preference or
    Browser tabs is off (which ends the session too)."""
    if stop_if_disabled() or not enabled():
        return {"error": NOT_ENABLED}
    session = session_of(owner, vid)
    if session is None or session.state == OFF:
        return {"error": OFF_NOTE}
    with session._lock:
        lines = [dict(s) for s in session.segments if s["id"] > since]
        partial = [dict(p) for p in session.partial.values()]
        state, detail = session.state, session.detail
    out_lines, size = [], 0
    for seg in reversed(lines):
        size += len(seg["text"]) + 24
        if size > MAX_ANSWER_CHARS:
            break
        out_lines.append(seg)
    out_lines.reverse()
    for seg in out_lines + partial:
        seg["time"] = time.strftime("%H:%M:%S", time.localtime(seg.pop("t")))
    out = {"listening": state == LISTENING, "state": state, "site": session.site,
           "lines": out_lines, "hearing_now": partial,
           "next_since": lines[-1]["id"] if lines else since}
    if len(out_lines) < len(lines):
        out["cut"] = "Older lines were left out; the person's transcript file has them all."
    if detail:
        out["note"] = detail
    return out


def listening_views(owner) -> list:
    """The view ids of window ``owner`` whose switch is on."""
    with _LOCK:
        return [vid for (oid, vid) in _SESSIONS if oid == id(owner)]


# ---- the chat's tools (`browser_listen`, `browser_transcript`) -------------------------


class Refused(Exception):
    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def _candidate_tabs(main, chat: str) -> list:
    """The tabs a chat's listen call may mean, best first: the tab it is
    bound to or was started on (`browser_drive`'s rule, D1745), then the tab
    on screen, never another chat's. A chat whose tab was closed or taken is
    refused until it has one again, as for the drive tools (D1765)."""
    from fused_render import browser_drive as drive

    try:
        own = [drive._bound_tab(main, chat, "read"), drive._chat_tab(main, chat)]
    except drive.Refused as exc:
        raise Refused(str(exc), exc.status) from None
    if not any(own) and chat in drive._LOST:
        raise Refused(drive.GONE, 409)
    try:
        front = drive._find_tab(main)
    except drive.Refused:
        front = None
    if front is not None and drive._another_chats(front, chat):
        front = None
    out = []
    for tab in (*own, front):
        if tab is not None and all((t.owner, t.vid) != (tab.owner, tab.vid) for t in out):
            out.append(tab)
    return out


def tool(body: dict, main=None) -> dict:
    """`{op: "on" | "off" | "transcript", since?, chat?}` from the chat's tools
    (route `POST /api/browser/listen`). Server thread. Raises Refused.
    `on` arrives here only after the person approved it on the card; the
    transcript is pre-allowed and refused unless the tab's switch is on."""
    body = body if isinstance(body, dict) else {}
    op = body.get("op")
    if op not in ("on", "off", "transcript"):
        raise Refused("op must be one of: on, off, transcript")
    if not enabled():
        raise Refused(NOT_ENABLED, 403)
    from fused_render import browser_drive as drive

    if main is None:
        why = drive.available()
        if why:
            raise Refused(why, 503)
        main = drive._engine_main()
    chat = body.get("chat")
    chat = chat if isinstance(chat, str) and drive._CHAT_RE.match(chat) else ""
    if op == "off":
        # What this chat started it can always stop, whoever has the tab now.
        with _LOCK:
            mine = [s for s in _SESSIONS.values() if chat and getattr(s, "chat", "") == chat]
        if mine:
            main(lambda: [stop(s.owner, s.vid, "off") for s in mine])
            return {"listening": False, "state": OFF}
    tabs = _candidate_tabs(main, chat)
    if op == "transcript":
        since = body.get("since")
        since = since if isinstance(since, int) and not isinstance(since, bool) and since >= 0 else 0
        for tab in tabs:
            if session_of(tab.owner, tab.vid) is not None:
                out = transcript(tab.owner, tab.vid, since)
                if "error" in out:
                    raise Refused(out["error"], 409)
                return out
        try:
            front = drive._find_tab(main)
        except Exception:  # noqa: BLE001 — it only words the refusal
            front = None
        if front is not None and session_of(front.owner, front.vid) is not None:
            raise Refused(OTHER_CHATS_CALL, 409)      # any other front tab was read above
        raise Refused(OFF_NOTE, 409)
    if not tabs:
        raise Refused(NO_TAB, 409)
    tab = tabs[0]
    if op == "off":
        main(lambda: stop(tab.owner, tab.vid, "off"))
        return {"listening": False, "state": OFF}
    on_already = session_of(tab.owner, tab.vid) is not None
    out = main(lambda: start(tab.owner, tab.vid, by="chat"))
    if out.get("error"):
        raise Refused(out["error"], 409)
    session = session_of(tab.owner, tab.vid)
    if session is not None and not on_already:
        session.chat = chat
    drive._bind(chat, tab)
    return {"listening": out["state"] == LISTENING, **out,
            "note": ("The person sees a live view of what you hear. Tell them in one short line "
                     "that you are listening; answer questions about the call from browser_transcript "
                     "(pass next_since back as since), not from screenshots.")}
