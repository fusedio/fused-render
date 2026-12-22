// THE PERSON'S SIDE OF A CALL, where tabs are a headless Chrome of the
// server's (SPEC §58 BT-39, D1813): while a tab of this window listens, this
// document captures the microphone (the person's browser asks them, as for any
// page) and sends it to this computer's own server, over the window's socket,
// as 16 kHz mono 16-bit PCM. Nothing is kept here; it stops with the last
// listening tab, with the socket, and with the document.

const RATE = 16000;
/** Behind by more than this (2 s), pieces are dropped, not queued. */
const MAX_BEHIND = 64000;

/** Averages the device's rate down to 16 kHz and posts 100 ms pieces. */
const WORKLET = `registerProcessor("fused-mic", class extends AudioWorkletProcessor {
  constructor() { super(); this.at = 0; this.sum = 0; this.n = 0; this.out = new Int16Array(${RATE / 10}); this.k = 0; }
  process(inputs) {
    const ch = inputs[0];
    if (!ch || !ch.length) return true;
    for (let i = 0; i < ch[0].length; i++) {
      let v = 0;
      for (const c of ch) v += c[i];
      this.sum += v / ch.length; this.n++;
      this.at += ${RATE} / sampleRate;
      if (this.at >= 1) {
        this.at -= 1;
        this.out[this.k++] = Math.max(-1, Math.min(1, this.sum / this.n)) * 32767;
        this.sum = 0; this.n = 0;
        if (this.k === this.out.length) { this.port.postMessage(this.out.slice().buffer); this.k = 0; }
      }
    }
    return true;
  }
});`;

let stream: MediaStream | null = null;
let ctx: AudioContext | null = null;
/** Each ask and each stop makes the ones before it stale. */
let turn = 0;

/** Why the browser gave no microphone, as the server words it. */
export function micWhy(name: unknown): "denied" | "missing" | "failed" {
  if (name === "NotAllowedError" || name === "SecurityError") return "denied";
  return name === "NotFoundError" || name === "OverconstrainedError" ? "missing" : "failed";
}

export function micStop(): void {
  turn++;
  for (const t of stream?.getTracks() ?? []) t.stop();
  stream = null;
  void ctx?.close().catch(() => {});
  ctx = null;
}

export function micFollow(on: boolean, ws: WebSocket): void {
  if (!on) {
    micStop();
    return;
  }
  const say = (state: { on: boolean; why?: string }) => {
    if (ws.readyState === 1) ws.send(JSON.stringify({ op: "mic", ...state }));
  };
  if (stream) say({ on: true }); // another tab of the window listens already
  else void start(ws, say);
}

async function start(ws: WebSocket, say: (state: { on: boolean; why?: string }) => void): Promise<void> {
  const mine = ++turn;
  try {
    const got = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    if (mine !== turn) {
      for (const t of got.getTracks()) t.stop();
      return;
    }
    stream = got;
    const c = (ctx = new AudioContext());
    const url = URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" }));
    try {
      await c.audioWorklet.addModule(url);
    } finally {
      URL.revokeObjectURL(url);
    }
    if (mine !== turn) return;
    // No output: nothing of it is ever played.
    const node = new AudioWorkletNode(c, "fused-mic", { numberOfOutputs: 0 });
    node.port.onmessage = (e: MessageEvent<ArrayBuffer>) => {
      if (mine === turn && ws.readyState === 1 && ws.bufferedAmount < MAX_BEHIND) ws.send(e.data);
    };
    c.createMediaStreamSource(got).connect(node);
    void c.resume();
    got.getAudioTracks()[0]?.addEventListener("ended", () => {
      if (mine !== turn) return;
      micStop();
      say({ on: false, why: "ended" });
    });
    say({ on: true });
  } catch (e) {
    if (mine !== turn) return;
    micStop();
    say({ on: false, why: micWhy((e as { name?: unknown } | null)?.name) });
  }
}
