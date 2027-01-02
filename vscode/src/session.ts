// Which canvas this window is working on, and keeping its sync running.
//
// A workspace folder that is a canvas clone (api.cloneOf) is the active
// canvas. Its watcher is started with sync/start, and kept alive by holding
// the server's sync/events socket open: the server stops a canvas's watcher
// IDLE_STOP_S (60 s) after its last events socket closes, and re-calling
// sync/start on a timer would instead let it stop and restart every minute
// (final push, lease release, new watcher). The socket also pushes every
// state change, so the status bar does not wait for its next poll.
import * as crypto from "node:crypto";
import * as http from "node:http";
import type { Socket } from "node:net";
import * as path from "node:path";
import * as vscode from "vscode";
import { ApiError, type FusedApi, type SyncState } from "./api";
import type { ActiveCanvas } from "./context";

/** Why sync/start refused, kept for the status bar. */
export interface SyncProblem {
  code: string | null;
  message: string;
  owner?: { pid?: number; port?: number };
}

const RECONNECT_MIN_MS = 2_000;
const RECONNECT_MAX_MS = 30_000;
/** Least time between two sync/start calls for one canvas. */
const REARM_MIN_MS = 5_000;
/** How often a refused start (another process owns the clone) is retried. */
const RETRY_REFUSED_MS = 30_000;

export class CanvasSession implements vscode.Disposable {
  private active: ActiveCanvas | undefined;
  private socket: EventsSocket | undefined;
  private lastStartAt = 0;
  private retryTimer: NodeJS.Timeout | undefined;
  private detecting: Promise<void> | undefined;
  private problem: SyncProblem | undefined;
  private readonly changed = new vscode.EventEmitter<void>();
  private readonly stateEmitter = new vscode.EventEmitter<SyncState>();
  private readonly disposables: vscode.Disposable[] = [this.changed, this.stateEmitter];

  /** Fires when the active canvas or its sync problem changes. */
  readonly onDidChange = this.changed.event;
  /** Fires with each state the events socket pushes. */
  readonly onDidState = this.stateEmitter.event;

  constructor(
    private readonly output: vscode.LogOutputChannel,
    private readonly api: () => FusedApi | undefined,
    private readonly onError: (error: unknown) => void,
  ) {
    this.disposables.push(vscode.workspace.onDidChangeWorkspaceFolders(() => void this.detect()));
  }

  activeCanvas(): ActiveCanvas | undefined {
    return this.active;
  }

  syncProblem(): SyncProblem | undefined {
    return this.problem;
  }

  /** Re-reads which workspace folder is a clone, then (re)starts its sync. */
  detect(): Promise<void> {
    this.detecting ??= this.detectOnce().finally(() => (this.detecting = undefined));
    return this.detecting;
  }

  private async detectOnce(): Promise<void> {
    const api = this.api();
    if (!api) {
      this.closeSocket();
      return;
    }
    let found: ActiveCanvas | undefined;
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      if (folder.uri.scheme !== "file") continue;
      try {
        const answer = await api.cloneOf(folder.uri.fsPath);
        if (answer.canvas) {
          found = { env: answer.canvas.env, name: answer.canvas.name, dir: folder.uri.fsPath };
          break;
        }
      } catch (error) {
        this.output.warn(`Could not ask whether ${folder.uri.fsPath} is a canvas: ${errorText(error)}`);
        return;
      }
    }
    const same =
      found && this.active && found.env === this.active.env && found.name === this.active.name && samePath(found.dir, this.active.dir);
    if (!same) {
      this.closeSocket();
      this.active = found;
      this.problem = undefined;
      if (found) this.output.info(`This window is working on canvas ${found.env}/${found.name} (${found.dir})`);
      this.changed.fire();
    }
    if (this.active) {
      await this.ensureSync(api, !same);
    }
  }

  /** Starts the watcher if it is not running and opens the events socket. */
  private async ensureSync(api: FusedApi, force: boolean): Promise<void> {
    const canvas = this.active;
    if (!canvas) return;
    if (force || !this.socket || this.socket.baseUrl !== api.baseUrl) {
      await this.start(api, canvas, true);
      this.openSocket(api, canvas);
    }
  }

  /** sync/start; on a refusal records why and retries later. */
  async start(api: FusedApi, canvas: ActiveCanvas, force = false): Promise<void> {
    if (!force && Date.now() - this.lastStartAt < REARM_MIN_MS) return;
    this.lastStartAt = Date.now();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    try {
      // A 2xx answer means the watcher runs; its `error` is the last publish's,
      // which the status bar reads from sync/state.
      await api.syncStart(canvas.env, canvas.name);
      this.setProblem(undefined);
    } catch (error) {
      if (error instanceof ApiError) {
        const owner = error.body?.["owner"];
        this.setProblem({
          code: error.code ?? (error.body?.["fix"] === "fused-login" ? "signed_out" : null),
          message: error.message,
          owner: owner && typeof owner === "object" ? (owner as SyncProblem["owner"]) : undefined,
        });
        this.output.warn(`Sync for ${canvas.env}/${canvas.name} did not start: ${error.message}`);
        this.onError(error);
      } else {
        this.setProblem({ code: null, message: errorText(error) });
        this.output.warn(`Sync for ${canvas.env}/${canvas.name} did not start: ${errorText(error)}`);
      }
      this.retryTimer = setTimeout(() => {
        const current = this.api();
        if (current && this.active === canvas) void this.start(current, canvas, true);
      }, RETRY_REFUSED_MS);
    }
  }

  private setProblem(problem: SyncProblem | undefined): void {
    if (problem?.message === this.problem?.message && problem?.code === this.problem?.code) return;
    this.problem = problem;
    this.changed.fire();
  }

  /** A state with no watcher means it stopped (or this server restarted): start it again. */
  noteState(state: SyncState): void {
    const api = this.api();
    const canvas = this.active;
    if (!api || !canvas || state.name !== canvas.name) return;
    // A refused start (another owner, not cloned) is retried on its own slower
    // timer; an unwatched state is the expected answer meanwhile.
    if (this.retryTimer) return;
    if (state.watching === false || state.watcher_epoch == null) void this.start(api, canvas);
  }

  private openSocket(api: FusedApi, canvas: ActiveCanvas): void {
    this.closeSocket();
    const socket = new EventsSocket(api.baseUrl, canvas, this.output, (state) => {
      this.stateEmitter.fire(state);
      this.noteState(state);
    });
    this.socket = socket;
    socket.connect();
  }

  private closeSocket(): void {
    this.socket?.close();
    this.socket = undefined;
  }

  /** The server went away or changed: drop the socket and look again. */
  serverChanged(): void {
    this.closeSocket();
    void this.detect();
  }

  dispose(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.closeSocket();
    for (const d of this.disposables) d.dispose();
  }
}

/** A minimal WebSocket client (RFC 6455) for /api/canvases/sync/events, on
 *  Node's http module: no runtime dependency, and it can send the Origin
 *  header the server's socket guard requires. It only needs to read text
 *  frames, answer pings and notice a close. Reconnects with backoff. */
class EventsSocket {
  private socket: Socket | undefined;
  private request: http.ClientRequest | undefined;
  private closed = false;
  private delay = RECONNECT_MIN_MS;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];

  constructor(
    readonly baseUrl: string,
    private readonly canvas: ActiveCanvas,
    private readonly output: vscode.LogOutputChannel,
    private readonly onState: (state: SyncState) => void,
  ) {}

  connect(): void {
    if (this.closed) return;
    const url = new URL("/api/canvases/sync/events", this.baseUrl);
    // Fused Render is plain http on loopback; without the socket the status
    // bar still polls.
    if (url.protocol !== "http:") return;
    url.searchParams.set("env", this.canvas.env);
    url.searchParams.set("name", this.canvas.name);
    const request = http.request(url, {
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64"),
        Origin: `${url.protocol}//${url.host}`,
      },
    });
    this.request = request;
    request.on("upgrade", (_response, socket, head) => {
      this.socket = socket;
      this.delay = RECONNECT_MIN_MS;
      this.buffer = Buffer.from(head);
      this.fragments = [];
      socket.setNoDelay(true);
      socket.on("data", (chunk: Buffer) => {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        this.readFrames();
      });
      socket.on("close", () => this.dropped());
      socket.on("error", () => socket.destroy());
      this.readFrames();
    });
    request.on("response", (response) => {
      this.output.warn(`Sync events for ${this.canvas.name} refused (HTTP ${response.statusCode})`);
      response.resume();
      this.dropped();
    });
    request.on("error", () => this.dropped());
    request.end();
  }

  private dropped(): void {
    this.socket = undefined;
    this.request = undefined;
    if (this.closed || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, this.delay);
    this.delay = Math.min(this.delay * 2, RECONNECT_MAX_MS);
  }

  private readFrames(): void {
    for (;;) {
      const buf = this.buffer;
      if (buf.length < 2) return;
      const fin = (buf[0] & 0x80) !== 0;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let length = buf[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buf.length < 4) return;
        length = buf.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buf.length < 10) return;
        length = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskAt = offset;
      if (masked) offset += 4;
      if (buf.length < offset + length) return;
      let payload = buf.subarray(offset, offset + length);
      if (masked) {
        const mask = buf.subarray(maskAt, maskAt + 4);
        payload = Buffer.from(payload.map((byte, i) => byte ^ mask[i % 4]));
      }
      this.buffer = buf.subarray(offset + length);
      this.handleFrame(fin, opcode, payload);
    }
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
    switch (opcode) {
      case 0x0: // continuation
      case 0x1: {
        this.fragments.push(payload);
        if (!fin) return;
        const text = Buffer.concat(this.fragments).toString("utf8");
        this.fragments = [];
        this.handleMessage(text);
        return;
      }
      case 0x8:
        this.send(0x8, payload.subarray(0, 2));
        this.socket?.end();
        return;
      case 0x9:
        this.send(0xa, payload);
        return;
      default:
        return; // binary and pong frames carry nothing for us
    }
  }

  private handleMessage(text: string): void {
    try {
      const message = JSON.parse(text) as { type?: string; state?: SyncState };
      if (message.type === "state" && message.state) this.onState(message.state);
    } catch {
      // Not JSON; the feed only sends JSON, so ignore it.
    }
  }

  /** Client frames must be masked. */
  private send(opcode: number, payload: Buffer): void {
    const socket = this.socket;
    if (!socket || socket.destroyed) return;
    const mask = crypto.randomBytes(4);
    const header =
      payload.length < 126
        ? Buffer.from([0x80 | opcode, 0x80 | payload.length])
        : Buffer.from([0x80 | opcode, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
    const body = Buffer.from(payload.map((byte, i) => byte ^ mask[i % 4]));
    socket.write(Buffer.concat([header, mask, body]));
  }

  close(): void {
    this.closed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    if (this.socket && !this.socket.destroyed) {
      this.send(0x8, Buffer.from([0x03, 0xe8])); // 1000: normal closure
      this.socket.end();
      const socket = this.socket;
      setTimeout(() => socket.destroy(), 1_000).unref();
    } else {
      this.request?.destroy();
    }
    this.socket = undefined;
    this.request = undefined;
  }
}

export function samePath(a: string, b: string): boolean {
  const norm = (p: string) => {
    const resolved = path.resolve(p).replace(/[\\/]+$/, "");
    return process.platform === "win32" || process.platform === "darwin" ? resolved.toLowerCase() : resolved;
  };
  return norm(a) === norm(b);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
