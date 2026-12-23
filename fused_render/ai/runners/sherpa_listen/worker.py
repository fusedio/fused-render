"""Live speech to text on sherpa-onnx, for "Claude listens" (D1811, BT-37).

Unlike every other runner this is not a server the supervisor polls: it is a
filter. PCM frames in on stdin, NDJSON text out on stdout, one process per
channel, ended by closing stdin (it finalizes) or by a kill (it does not).
`browser_listen_local.py` is the only caller. Two commands:

    worker.py fetch  '{"language": "en"}'   the model into the Hub cache
    worker.py listen '{"language": "en"}'   transcribe stdin

stdin of `listen` is frames: `FRAME` (first sample's position in the caller's
clock, byte count), then 16 kHz mono 16-bit little-endian PCM. The position is
explicit because the caller may drop old audio (a slow machine, a first
download): a gap ends the words before it and times stay right after it.

stdout: {"type": "assets", "percent"} | {"type": "ready"} |
{"type": "segment", "start", "end", "text", "final"} |
{"type": "done", "ok", "error"?: {"type", "message"}}.

TRUE STREAMING, not voice-activity cuts: the model is a streaming transducer
that takes 1.28 s of sound at a time and never takes a word back, so words
show within about 2 s while someone is still talking, and a line becomes final
at the end of its sentence instead of when the speaker stops.

PRIVACY: sound lives in this process's memory only. Nothing here writes or
logs audio or words; only text leaves, on stdout.
"""
import json
import os
import queue
import struct
import sys
import threading

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import formats  # noqa: E402

RATE = 16000
FRAME = struct.Struct("<qI")
#: A pause this long ends a line.
PAUSE_S = 0.8
#: No sound arriving at all for this long ends the line too (a page that
#: sends nothing while it is silent).
IDLE_S = 1.2
#: Silence fed after the last sound so the model gives its last words: more
#: than one chunk (1.28 s) plus its look-ahead.
TAIL_S = 2.0
#: A sentence shorter than this waits for the next one ("Okay." alone teaches
#: no voice, D1798); a question never waits.
MIN_LINE_S = 2.0
#: A line with no sentence end is cut at a word after this long.
MAX_LINE_S = 20.0
#: The model dates a word a little after it starts.
LEAD_S = 0.2


def emit(**fields):
    sys.stdout.write(json.dumps(fields) + "\n")
    sys.stdout.flush()


class Lines:
    """Tokens with their times -> lines. `take` gets every token of the
    current stretch so far (the model only ever appends) and answers the new
    final lines and the words still open, as (start, end, text)."""

    def __init__(self):
        self.done = 0   # tokens already in a final line

    def _line(self, tokens, times, a, b):
        text = "".join(tokens[a:b]).strip()
        if not text:
            return None
        end = times[b - 1] + LEAD_S
        if b < len(times):
            end = min(end, times[b])
        return max(0.0, times[a] - LEAD_S), max(end, times[a]), text

    def _cut(self, tokens, times):
        """The end of the next final line, or None."""
        a = self.done
        for i in range(a, len(tokens) - 1):
            if tokens[i][-1:] not in (".", "?", "!") or not tokens[i + 1].startswith(" "):
                continue
            if tokens[i].endswith("?") or times[i] - times[a] >= MIN_LINE_S:
                return i + 1
        if len(tokens) > a and times[-1] - times[a] > MAX_LINE_S:
            for i in range(len(tokens) - 1, a, -1):
                if tokens[i].startswith(" "):
                    return i
        return None

    def take(self, tokens, times, last=False):
        finals = []
        while True:
            cut = self._cut(tokens, times)
            if cut is None:
                break
            line = self._line(tokens, times, self.done, cut)
            self.done = cut
            if line:
                finals.append(line)
        rest = self._line(tokens, times, self.done, len(tokens)) if len(tokens) > self.done else None
        if last:
            self.done = 0
            return finals + ([rest] if rest else []), None
        return finals, rest


class Listener:
    """One channel: frames in (`hear`), segments out (`say`)."""

    def __init__(self, recognizer, say):
        self.rec, self.say = recognizer, say
        self._fresh(0)

    def _fresh(self, position):
        self.stream = self.rec.create_stream()
        self.base, self.fed = position, 0
        self.lines, self.shown = Lines(), ""

    def hear(self, position, samples):
        if position != self.base + self.fed:
            self.flush()
            self.base = position
        self.stream.accept_waveform(RATE, samples)
        self.fed += len(samples)
        self._decode()
        if self.rec.is_endpoint(self.stream):
            self._report(last=True)
            self.rec.reset(self.stream)   # keeps the sound not decoded yet

    def flush(self):
        """The words heard so far are final; what comes next starts afresh."""
        if not self.fed:
            return
        import numpy as np

        self.stream.accept_waveform(RATE, np.zeros(int(TAIL_S * RATE), dtype=np.float32))
        self._decode()
        self._report(last=True)
        self._fresh(self.base + self.fed)

    def _decode(self):
        moved = False
        while self.rec.is_ready(self.stream):
            self.rec.decode_stream(self.stream)
            moved = True
        if moved:
            self._report()

    def _report(self, last=False):
        at = self.base / RATE + self.rec.start_time(self.stream)
        # Never past the sound really heard (the tail is silence of our own).
        until = (self.base + self.fed) / RATE
        finals, rest = self.lines.take(self.rec.tokens(self.stream),
                                       self.rec.timestamps(self.stream), last)
        for start, end, text in finals:
            self.say(at + start, min(until, at + end), text, True)
        text = rest[2] if rest else ""
        if text and (finals or text != self.shown):
            self.say(at + rest[0], min(until, at + rest[1]), text, False)
        self.shown = text


def _model_dir(language):
    """The model in the Hub cache, fetched when missing. The commit is pinned:
    a cached copy opens no connection, and the repo changing changes nothing."""
    import worker_base

    repo, commit = formats.LISTEN_MODELS[language][:2]
    there = os.path.join(worker_base.repo_folder(repo), "snapshots", commit)
    if all(os.path.isfile(os.path.join(there, name)) for name in formats.LISTEN_FILES):
        return there
    return worker_base.download_snapshot(
        repo, allow_patterns=list(formats.LISTEN_FILES), revision=commit)


def fetch(language):
    import worker_base

    repo, _commit, size = formats.LISTEN_MODELS[language]
    folder, stop = worker_base.repo_folder(repo), threading.Event()

    def tick():
        while not stop.wait(0.5):
            emit(type="assets", percent=min(99, int(100 * (worker_base.bytes_on_disk(folder) or 0) / size)))

    threading.Thread(target=tick, daemon=True).start()
    try:
        _model_dir(language)
    finally:
        stop.set()


def recognizer(path):
    import sherpa_onnx

    at = lambda name: os.path.join(path, name)  # noqa: E731
    # One thread: a second of sound takes about 15 ms of an M4 core, and two
    # channels run beside a video call. CPU everywhere, as `../diarize.py` says.
    return sherpa_onnx.OnlineRecognizer.from_transducer(
        tokens=at("tokens.txt"), encoder=at("encoder.onnx"), decoder=at("decoder.onnx"),
        joiner=at("joiner.onnx"), num_threads=1, provider="cpu",
        enable_endpoint_detection=True, rule1_min_trailing_silence=2.4,
        rule2_min_trailing_silence=PAUSE_S, rule3_min_utterance_length=1e9)


def _read(stream, out):
    """stdin's frames into `out`; None at the end of sound."""
    try:
        while True:
            head = stream.read(FRAME.size)
            if len(head) < FRAME.size:
                break
            position, size = FRAME.unpack(head)
            pcm = stream.read(size)
            if len(pcm) < size:
                break
            out.put((position, pcm))
    except (OSError, ValueError):
        pass
    out.put(None)


def listen(language):
    import numpy as np

    listener = Listener(recognizer(_model_dir(language)),
                        lambda start, end, text, final: emit(
                            type="segment", start=round(start, 3), end=round(end, 3), text=text, final=final))
    emit(type="ready")
    frames = queue.Queue(maxsize=8)   # a slow machine's backlog stays with the caller, which bounds it
    threading.Thread(target=_read, args=(sys.stdin.buffer, frames), daemon=True).start()
    while True:
        try:
            got = frames.get(timeout=IDLE_S)
        except queue.Empty:
            listener.flush()
            continue
        if got is None:
            listener.flush()
            return
        position, pcm = got
        listener.hear(position, np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768)


def _imports():
    """All that a download loads, before a thread blocks in a read of stdin:
    on Windows that can deadlock the loading of a DLL. huggingface_hub loads
    its parts on first use, so they are named one by one."""
    import encodings.idna  # noqa: F401 - loaded by the first connection

    import huggingface_hub.file_download  # noqa: F401
    import huggingface_hub.hf_api  # noqa: F401
    import psutil  # noqa: F401
    from huggingface_hub import HfApi, hf_hub_download, snapshot_download  # noqa: F401

    import worker_base  # noqa: F401

    try:
        import hf_xet  # noqa: F401 - its native downloader, where it has one
    except ImportError:
        pass


def _die_with_parent():
    """`fetch` hears nothing, so stdin closing means the app has gone."""
    def wait():
        try:
            sys.stdin.buffer.read()
        except (OSError, ValueError):
            pass
        os._exit(1)

    threading.Thread(target=wait, daemon=True).start()


def main(argv):
    try:
        command, language = argv[1], json.loads(argv[2])["language"]
        if command == "fetch":
            _imports()
            _die_with_parent()
            fetch(language)
        else:
            listen(language)
    except Exception as e:  # noqa: BLE001 - the caller turns it into one plain line
        emit(type="done", ok=False, error={"type": type(e).__name__, "message": str(e)[:300]})
        return 1
    emit(type="done", ok=True)
    return 0


if __name__ == "__main__":
    code = main(sys.argv)
    sys.stdout.flush()
    # Not a normal exit: a daemon thread may sit in a read of stdin, which
    # Python's shutdown can abort on.
    os._exit(code)
