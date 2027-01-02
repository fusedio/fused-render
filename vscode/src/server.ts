// Finds the Fused Render server this extension talks to, and starts one as a
// hidden sidecar when asked. Resolution order: the `fused.serverUrl` setting,
// then a server already on the default port, then (only on demand) a
// `<fused.serverCommand> serve` child on a free port.
//
// Opening a canvas folder in the current window restarts the extension host,
// which would kill the sidecar mid-task. So the sidecar writes its output to a
// log file rather than to pipes (it outlives this process without a broken
// pipe), and before such a reload it is handed over: the restarted extension
// adopts it, and becomes the one that stops it.
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import * as vscode from "vscode";
import { FusedApi, type Health } from "./api";

const DEFAULT_URL = "http://127.0.0.1:1777";
/** How often the server is probed so one started or stopped later is noticed. */
const PROBE_INTERVAL_MS = 10_000;
/** A first `serve` imports a lot and builds its index; allow it time. */
const START_TIMEOUT_MS = 120_000;
/** A hand-over not picked up within this long is stale (the reload did not happen). */
const HANDOFF_TTL_MS = 60_000;
const LOG_TAIL_MS = 500;
const ERROR_TAIL_LINES = 6;

const SIDECAR_KEY = "fused.sidecar";
const HANDOFF_KEY = "fused.sidecarHandoff";

/** A sidecar some window of this extension started. */
interface SidecarRecord {
  url: string;
  pid: number;
  log: string;
  at?: number;
}

export type ServerState = "none" | "starting" | "ready";

export class ServerManager implements vscode.Disposable {
  private current: FusedApi | undefined;
  private bootId: string | undefined;
  /** The sidecar this window is responsible for stopping, if any. */
  private owned: { record: SidecarRecord; child?: childProcess.ChildProcess } | undefined;
  private handingOff: NodeJS.Timeout | undefined;
  private tail: { timer: NodeJS.Timeout; read: () => void } | undefined;
  private starting: Promise<FusedApi> | undefined;
  private probing: Promise<void> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private readonly changed = new vscode.EventEmitter<void>();
  private readonly disposables: vscode.Disposable[] = [];

  /** Fires when the server appears, disappears, is replaced or starts booting. */
  readonly onDidChange = this.changed.event;

  constructor(
    private readonly output: vscode.LogOutputChannel,
    private readonly storageDir: string,
    private readonly globalState: vscode.Memento,
  ) {
    this.disposables.push(
      this.changed,
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("fused.serverUrl")) {
          this.setApi(undefined);
          void this.probe();
        }
      }),
    );
  }

  get state(): ServerState {
    if (this.current) return "ready";
    return this.starting ? "starting" : "none";
  }

  api(): FusedApi | undefined {
    return this.current;
  }

  /** Adopts a handed-over sidecar, probes now, then on an interval. Never starts a server. */
  async activate(): Promise<void> {
    await this.adoptHandoff();
    this.timer = setInterval(() => void this.probe(), PROBE_INTERVAL_MS);
    await this.probe();
  }

  private async adoptHandoff(): Promise<void> {
    const record = this.globalState.get<SidecarRecord>(HANDOFF_KEY);
    if (!record) return;
    await this.globalState.update(HANDOFF_KEY, undefined);
    if (!record.at || Date.now() - record.at > HANDOFF_TTL_MS) return;
    const api = new FusedApi(record.url);
    try {
      const health = await api.health();
      if (health.pid !== record.pid) return;
      this.owned = { record };
      this.tailLog(record.log, true);
      this.output.info(`Took over Fused Render (pid ${record.pid}) started before the window reloaded`);
      this.setApi(api, bootIdOf(health));
    } catch {
      // It did not survive the reload; a later command starts another.
    }
  }

  /** Checks the current server still answers, or looks for one if there is none. */
  probe(): Promise<void> {
    this.probing ??= this.probeOnce().finally(() => (this.probing = undefined));
    return this.probing;
  }

  private async probeOnce(): Promise<void> {
    if (this.current) {
      try {
        const bootId = bootIdOf(await this.current.health());
        if (this.bootId !== undefined && bootId !== this.bootId) {
          this.output.info(`Fused Render at ${this.current.baseUrl} restarted`);
          this.bootId = bootId;
          this.changed.fire();
        }
        return;
      } catch {
        this.output.warn(`Fused Render at ${this.current.baseUrl} stopped answering`);
        this.setApi(undefined);
      }
    }
    if (this.starting) return;
    const found = await this.find();
    if (found && !this.current && !this.starting) this.setApi(found.api, found.bootId);
  }

  /** The first server that answers: the configured URL alone when one is set;
   *  else this window's sidecar, the default port, another window's sidecar. */
  private async find(): Promise<{ api: FusedApi; bootId: string } | undefined> {
    const configured = configuredUrl();
    const candidates = configured
      ? [configured]
      : [this.owned?.record.url, DEFAULT_URL, this.globalState.get<SidecarRecord>(SIDECAR_KEY)?.url];
    const seen = new Set<string>();
    for (const url of candidates) {
      if (!url || seen.has(url)) continue;
      seen.add(url);
      const api = new FusedApi(url);
      try {
        return { api, bootId: bootIdOf(await api.health()) };
      } catch {
        // Not there; try the next one.
      }
    }
    return undefined;
  }

  private setApi(api: FusedApi | undefined, bootId?: string): void {
    const before = this.current?.baseUrl;
    this.current = api;
    this.bootId = bootId;
    if (api && api.baseUrl !== before) this.output.info(`Using Fused Render at ${api.baseUrl}`);
    if (api?.baseUrl !== before) this.changed.fire();
  }

  /** The client, attaching to a running server or starting one. Rejects with
   *  a message fit to show the user. */
  async requireApi(): Promise<FusedApi> {
    if (this.current) return this.current;
    if (this.starting) return this.starting;
    await this.probe();
    if (this.current) return this.current;
    return this.start();
  }

  /** Starts `<fused.serverCommand> serve` unless a server already answers. */
  start(): Promise<FusedApi> {
    if (this.current) return Promise.resolve(this.current);
    if (!this.starting) {
      this.starting = this.spawnServer().finally(() => {
        this.starting = undefined;
        this.changed.fire();
      });
      this.changed.fire();
    }
    return this.starting;
  }

  private async spawnServer(): Promise<FusedApi> {
    const found = await this.find();
    if (found) {
      this.setApi(found.api, found.bootId);
      return found.api;
    }
    const url = configuredUrl();
    if (url) {
      throw new Error(`No Fused Render server answers at ${url}. Start it there, or clear the fused.serverUrl setting to let the extension start one.`);
    }
    const commandLine = vscode.workspace.getConfiguration("fused").get<string>("serverCommand") || "fused-render";
    const [command, ...prefix] = splitCommandLine(commandLine);
    if (!command) throw new Error("The fused.serverCommand setting is empty.");
    const port = await freePort();
    const args = [...prefix, "serve", "--no-browser", "--port", String(port)];
    this.output.info(`Starting Fused Render: ${[command, ...args].join(" ")}`);

    fs.mkdirSync(this.storageDir, { recursive: true });
    const log = path.join(this.storageDir, `server-${port}.log`);
    const fd = fs.openSync(log, "w");
    let child: childProcess.ChildProcess;
    try {
      child = childProcess.spawn(command, args, {
        env: { ...process.env, PYTHONUNBUFFERED: "1" },
        stdio: ["ignore", fd, fd],
        windowsHide: true,
      });
    } finally {
      fs.closeSync(fd);
    }
    this.tailLog(log, false);

    const exited = new Promise<never>((_, reject) => {
      child.once("error", (error: NodeJS.ErrnoException) => {
        reject(
          new Error(
            error.code === "ENOENT"
              ? `Could not find "${command}". Install Fused Render (pip install "fused-render[all]") or set the fused.serverCommand setting.`
              : `Could not start Fused Render: ${error.message}`,
          ),
        );
      });
      child.once("exit", (code, signal) => {
        const tail = lastLines(log, ERROR_TAIL_LINES);
        const how = signal ? `signal ${signal}` : `exit code ${code}`;
        reject(new Error(`Fused Render stopped while starting (${how})${tail ? `:\n${tail}` : "."}`));
      });
    });
    // Read only by the race below; a later exit is handled on its own.
    exited.catch(() => undefined);

    const api = new FusedApi(`http://127.0.0.1:${port}`);
    const stopWaiting = new AbortController();
    try {
      const health = await Promise.race([waitForHealth(api, START_TIMEOUT_MS, stopWaiting.signal), exited]);
      const record: SidecarRecord = { url: api.baseUrl, pid: health.pid, log };
      this.owned = { record, child };
      await this.globalState.update(SIDECAR_KEY, record);
      child.once("exit", (code, signal) => {
        if (this.owned?.child !== child) return;
        this.output.warn(`Fused Render (pid ${child.pid}) exited (${signal ? `signal ${signal}` : `code ${code}`})`);
        this.forgetOwned();
        if (this.current?.baseUrl === api.baseUrl) this.setApi(undefined);
      });
      this.output.info(`Fused Render started (pid ${child.pid}, version ${health.version})`);
      this.setApi(api, bootIdOf(health));
      return api;
    } catch (error) {
      stopWaiting.abort();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      this.stopTail();
      const message = error instanceof Error ? error.message : String(error);
      this.output.error(message);
      throw error instanceof Error ? error : new Error(message);
    }
  }

  /** Copies the sidecar's log file into the output channel as it grows. */
  private tailLog(log: string, fromEnd: boolean): void {
    this.stopTail();
    let position = 0;
    if (fromEnd) {
      try {
        position = fs.statSync(log).size;
      } catch {
        return;
      }
    }
    let partial = "";
    const read = () => {
      try {
        const size = fs.statSync(log).size;
        if (size <= position) return;
        const buffer = Buffer.alloc(Math.min(size - position, 1 << 20));
        const fd = fs.openSync(log, "r");
        try {
          position += fs.readSync(fd, buffer, 0, buffer.length, position);
        } finally {
          fs.closeSync(fd);
        }
        const lines = (partial + buffer.toString("utf8")).split(/\r?\n/);
        partial = lines.pop() ?? "";
        for (const line of lines) if (line.trim()) this.output.info(`[server] ${line}`);
      } catch {
        // The file is gone or unreadable; nothing to copy.
      }
    };
    this.tail = { timer: setInterval(read, LOG_TAIL_MS), read };
  }

  /** Stops copying the log, after copying what is already there. */
  private stopTail(): void {
    if (!this.tail) return;
    clearInterval(this.tail.timer);
    this.tail.read();
    this.tail = undefined;
  }

  /** Whether this window started (or took over) the running server. */
  ownsServer(): boolean {
    return this.owned !== undefined;
  }

  /** Call right before reopening this window on another folder: the restarted
   *  extension takes over this window's sidecar instead of it being stopped. */
  async handOff(): Promise<void> {
    if (!this.owned) return;
    await this.globalState.update(HANDOFF_KEY, { ...this.owned.record, at: Date.now() });
    if (this.handingOff) clearTimeout(this.handingOff);
    // Still running after the TTL: the reload was cancelled; own it again.
    this.handingOff = setTimeout(() => {
      this.handingOff = undefined;
      void this.globalState.update(HANDOFF_KEY, undefined);
    }, HANDOFF_TTL_MS);
  }

  private forgetOwned(): void {
    const record = this.owned?.record;
    this.owned = undefined;
    this.stopTail();
    if (record && this.globalState.get<SidecarRecord>(SIDECAR_KEY)?.pid === record.pid) {
      void this.globalState.update(SIDECAR_KEY, undefined);
    }
  }

  /** Stops a server this window started or took over; one it attached to keeps
   *  running, and so does one being handed over to the reloaded window. */
  async stopOwnServer(): Promise<void> {
    const owned = this.owned;
    if (!owned || this.handingOff) return;
    const pid = owned.record.pid;
    this.forgetOwned();
    if (!isAlive(pid)) return;
    this.output.info(`Stopping Fused Render (pid ${pid})`);
    signal(pid, owned.child, "SIGTERM");
    // The server releases canvas leases on the way out; give it a moment,
    // then make sure it is gone.
    const deadline = Date.now() + 5_000;
    while (isAlive(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
    if (isAlive(pid)) signal(pid, owned.child, "SIGKILL");
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.handingOff) clearTimeout(this.handingOff);
    this.stopTail();
    for (const d of this.disposables) d.dispose();
  }
}

function signal(pid: number, child: childProcess.ChildProcess | undefined, name: NodeJS.Signals): void {
  // `child` may be a launcher (uvx, a shim) around the server whose pid the
  // health answer gave: signal both.
  if (child) child.kill(name);
  if (child?.pid === pid) return;
  try {
    process.kill(pid, name);
  } catch {
    // Already gone.
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function bootIdOf(health: Health): string {
  return typeof health["boot_id"] === "string" ? health["boot_id"] : String(health.pid);
}

function configuredUrl(): string {
  return (vscode.workspace.getConfiguration("fused").get<string>("serverUrl") ?? "").trim();
}

/** Splits a command line on whitespace, honouring double and single quotes,
 *  so the setting can hold a launcher such as `uvx fused-render`. */
export function splitCommandLine(line: string): string[] {
  const parts: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (let match = pattern.exec(line); match; match = pattern.exec(line)) {
    parts.push(match[1] ?? match[2] ?? match[3] ?? "");
  }
  return parts;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error("Could not find a free port."))));
    });
  });
}

async function waitForHealth(api: FusedApi, timeoutMs: number, stop: AbortSignal): Promise<Health> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await api.health();
    } catch {
      if (stop.aborted) throw new Error("Stopped waiting for Fused Render.");
      if (Date.now() > deadline) throw new Error(`Fused Render did not answer at ${api.baseUrl} within ${timeoutMs / 1000} s.`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

function lastLines(file: string, count: number): string {
  try {
    const text = fs.readFileSync(file, "utf8");
    return text
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .slice(-count)
      .join("\n");
  } catch {
    return "";
  }
}
