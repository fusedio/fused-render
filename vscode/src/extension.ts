// Entry point: builds the one FusedContext, keeps the `fused.state` context
// key current, and registers the commands, the canvases view and the sync
// status bar item. The canvas panel and the agent tools register themselves.
import * as vscode from "vscode";
import { ApiError, type CanvasesStatus, type FusedApi } from "./api";
import { registerCanvasPanel } from "./canvasPanel";
import { CanvasTreeProvider } from "./canvasTree";
import { canvasArgument, type ActiveCanvas, type CanvasRef, type FusedContext } from "./context";
import { ServerManager } from "./server";
import { CanvasSession, samePath } from "./session";
import { SyncStatusBar } from "./syncStatus";
import { registerAgentTools } from "./tools";

type FusedState = "no-server" | "starting" | "disabled" | "signed-out" | "ready";

/** One-shot "show the canvas panel when this folder opens", carried across
 *  the window reload that opening a folder causes. */
const SHOW_PANEL_KEY = "fused.showPanelFor";
const SHOW_PANEL_TTL_MS = 120_000;
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;

let server: ServerManager | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const output = vscode.window.createOutputChannel("Fused", { log: true });
  context.subscriptions.push(output);

  server = new ServerManager(output, context.globalStorageUri.fsPath, context.globalState);
  const manager = server;
  context.subscriptions.push(manager);

  const changed = new vscode.EventEmitter<void>();
  context.subscriptions.push(changed);

  let status: CanvasesStatus | undefined;
  let state: FusedState | undefined;
  // Fused Render keeps canvases behind an opt-in preference; the view asks
  // before turning it on rather than changing the app's settings unasked.
  let enabled = true;

  const session = new CanvasSession(output, () => manager.api(), (error) => noteSignedOut(error));
  context.subscriptions.push(session);

  const fused: FusedContext = {
    output,
    api: () => manager.api(),
    requireApi: () => manager.requireApi(),
    activeCanvas: () => session.activeCanvas(),
    onDidChange: changed.event,
  };

  /** The setting, else the server's default environment. */
  const environment = (): string | undefined =>
    vscode.workspace.getConfiguration("fused").get<string>("environment")?.trim() || status?.workbench_env || undefined;

  function setState(next: FusedState): void {
    if (next === state) return;
    state = next;
    void vscode.commands.executeCommand("setContext", "fused.state", next);
  }

  function computeState(): void {
    if (!manager.api()) setState(manager.state === "starting" ? "starting" : "no-server");
    else if (!status) setState("starting");
    else if (!enabled) setState("disabled");
    else setState(status.logged_in ? "ready" : "signed-out");
  }

  /** Re-reads sign-in; returns the status (undefined without a server). */
  async function refreshStatus(): Promise<CanvasesStatus | undefined> {
    const api = manager.api();
    if (!api) {
      status = undefined;
      computeState();
      return undefined;
    }
    try {
      const env = vscode.workspace.getConfiguration("fused").get<string>("environment")?.trim() || undefined;
      const [next, nextEnabled] = await Promise.all([api.status(env), api.canvasesEnabled()]);
      const enabledChanged = nextEnabled !== enabled;
      if (enabledChanged) {
        enabled = nextEnabled;
        // Folder detection answers "not a canvas" while the preference is off.
        if (enabled) void session.detect();
      }
      const loginChanged =
        enabledChanged || next.logged_in !== status?.logged_in || next.workbench_env !== status?.workbench_env;
      status = next;
      computeState();
      if (loginChanged) {
        tree.refresh();
        changed.fire();
      }
      return next;
    } catch (error) {
      output.warn(`Could not read the sign-in status: ${errorMessage(error)}`);
      return status;
    }
  }

  /** A "not signed in" answer flips the view to its sign-in prompt. */
  function noteSignedOut(error: unknown): boolean {
    if (!isSignedOut(error)) return false;
    if (status?.logged_in) {
      status = { ...status, logged_in: false };
      computeState();
      changed.fire();
    }
    return true;
  }

  /** Shows a failed command's error; every command funnels through here. */
  function report(error: unknown): void {
    if (noteSignedOut(error)) {
      void vscode.window.showWarningMessage("You are signed out of Fused.", "Sign in").then((choice) => {
        if (choice) void vscode.commands.executeCommand("fused.signIn");
      });
      return;
    }
    if (error instanceof vscode.CancellationError) return;
    const message = errorMessage(error);
    output.error(message);
    if (!(error instanceof ApiError) && error instanceof TypeError) {
      // fetch failed: the server is likely gone; notice it now.
      void manager.probe();
      void vscode.window.showErrorMessage(`Could not reach Fused Render: ${message}`, "Show output").then((choice) => {
        if (choice) output.show();
      });
      return;
    }
    void vscode.window.showErrorMessage(message);
  }

  function command(id: string, handler: (...args: unknown[]) => unknown): void {
    context.subscriptions.push(
      vscode.commands.registerCommand(id, async (...args: unknown[]) => {
        try {
          return await handler(...args);
        } catch (error) {
          report(error);
          return undefined;
        }
      }),
    );
  }

  /** The canvas a command acts on, or an error when there is none. */
  function targetCanvas(arg: unknown): CanvasRef {
    const ref = canvasArgument(arg, fused);
    if (!ref) throw new Error("No canvas is open in this window. Open one from the Fused view first.");
    return ref;
  }

  const tree = new CanvasTreeProvider(fused, {
    environment,
    ready: () => state === "ready",
    onError: (error) => {
      if (!noteSignedOut(error)) output.warn(`Could not list canvases: ${errorMessage(error)}`);
    },
  });
  context.subscriptions.push(tree, vscode.window.registerTreeDataProvider("fused.canvases", tree));

  const statusBar = new SyncStatusBar(fused, session);
  context.subscriptions.push(statusBar);

  manager.onDidChange(
    async () => {
      computeState();
      session.serverChanged();
      await refreshStatus();
      tree.refresh();
      changed.fire();
    },
    undefined,
    context.subscriptions,
  );
  session.onDidChange(
    () => {
      tree.refresh();
      changed.fire();
    },
    undefined,
    context.subscriptions,
  );
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("fused.environment")) {
        void refreshStatus().then(() => tree.refresh(true));
      }
    }),
  );
  // Sign-in can change outside this window (the canvas page, the CLI), and
  // the probe interval is the cheapest place to notice it.
  const statusTimer = setInterval(() => void refreshStatus(), 15_000);
  context.subscriptions.push({ dispose: () => clearInterval(statusTimer) });

  // --- commands --------------------------------------------------------------

  command("fused.showOutput", () => output.show());

  command("fused.startServer", async () => {
    const already = manager.api();
    if (already) {
      void vscode.window.showInformationMessage(`Fused Render is running at ${already.baseUrl}.`);
      return;
    }
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Starting Fused Render" },
      () => manager.start(),
    );
  });

  command("fused.refresh", async () => {
    await manager.probe();
    await refreshStatus();
    await session.detect();
    tree.refresh(true);
  });

  command("fused.signIn", async () => {
    const api = await fused.requireApi();
    const env = environment();
    const current = await api.status(env);
    if (current.logged_in) {
      await refreshStatus();
      void vscode.window.showInformationMessage("You are already signed in to Fused.");
      return;
    }
    try {
      await api.login(env);
    } catch (error) {
      // Another sign-in already waiting in the browser is fine: wait for it.
      if (!(error instanceof ApiError && error.code === "login_busy")) throw error;
    }
    const signedIn = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Signing in to Fused", cancellable: true },
      async (progress, token) => {
        progress.report({ message: "Finish signing in in your browser." });
        let offered = false;
        let inFlight = false;
        const deadline = Date.now() + SIGN_IN_TIMEOUT_MS;
        while (Date.now() < deadline) {
          if (token.isCancellationRequested) return false;
          const [next, nextEnabled] = await Promise.all([api.status(env), api.canvasesEnabled()]);
      if (nextEnabled !== enabled) {
        enabled = nextEnabled;
        // Folder detection answers "not a canvas" while the preference is off.
        if (enabled) void session.detect();
      }
          if (next.logged_in) return true;
          if (next.login_error) throw new Error(`Sign-in failed: ${next.login_error}`);
          if (next.login_url && !offered) {
            offered = true;
            const url = next.login_url;
            void vscode.window
              .showInformationMessage("Your browser should open the Fused sign-in page.", "Open sign-in page")
              .then((choice) => {
                if (choice) void vscode.env.openExternal(vscode.Uri.parse(url));
              });
          }
          // The sign-in ended without credentials (the browser tab was closed, say).
          if (inFlight && !next.login_in_flight) break;
          inFlight ||= next.login_in_flight;
          await sleep(1_500, token);
        }
        return false;
      },
    );
    await refreshStatus();
    if (signedIn) {
      void vscode.window.showInformationMessage("Signed in to Fused.");
      tree.refresh(true);
      void session.detect();
    } else if (!status?.logged_in) {
      void vscode.window.showWarningMessage("Not signed in to Fused.");
    }
  });

  command("fused.enableCanvases", async () => {
    await (await manager.requireApi()).setCanvasesEnabled(true);
    await refreshStatus();
    tree.refresh();
  });

  command("fused.signOut", async () => {
    const api = await fused.requireApi();
    await api.logout(environment());
    await refreshStatus();
    void vscode.window.showInformationMessage("Signed out of Fused.");
  });

  command("fused.switchEnvironment", async () => {
    const api = await fused.requireApi();
    const current = await api.status();
    const envs = current.enabled_envs?.length ? current.enabled_envs : Object.keys(current.envs);
    const active = environment();
    const pick = await vscode.window.showQuickPick(
      envs.map((env) => {
        const label = current.envs[env]?.["label"];
        return {
          label: env,
          description: [typeof label === "string" ? label : undefined, env === active ? "current" : undefined]
            .filter(Boolean)
            .join(" · "),
        };
      }),
      { title: "Fused environment", placeHolder: "Environment to list canvases from" },
    );
    if (!pick || pick.label === active) return;
    // The configuration listener refreshes the status and the view.
    await vscode.workspace.getConfiguration("fused").update("environment", pick.label, vscode.ConfigurationTarget.Global);
  });

  command("fused.openCanvas", async (arg?: unknown) => {
    const api = await fused.requireApi();
    let ref = canvasArgument(arg, fused);
    if (!ref) ref = await pickCanvas(api);
    if (!ref) return;
    const dir = await ensureClonedAndSyncing(api, ref);
    const open = vscode.workspace.workspaceFolders?.some((folder) => samePath(folder.uri.fsPath, dir));
    if (open) {
      await session.detect();
      await vscode.commands.executeCommand("fused.showCanvasPanel", ref);
      return;
    }
    const choice = await vscode.window.showQuickPick(
      [
        { label: "This window", description: "Replace the open folder", newWindow: false },
        { label: "New window", newWindow: true },
      ],
      { title: `Open canvas ${ref.name}`, placeHolder: "Where to open the canvas folder" },
    );
    if (!choice) return;
    await context.globalState.update(SHOW_PANEL_KEY, { dir, at: Date.now() });
    // This window reloads onto the folder: hand the sidecar to the reloaded extension.
    if (!choice.newWindow) await manager.handOff();
    await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(dir), { forceNewWindow: choice.newWindow });
  });

  async function pickCanvas(api: FusedApi): Promise<CanvasRef | undefined> {
    const env = environment();
    if (!env) throw new Error("Could not tell which Fused environment to use.");
    const entries = await api.list(env);
    const sorted = [...entries].sort((a, b) => Number(b.cloned) - Number(a.cloned));
    const pick = await vscode.window.showQuickPick(
      sorted.map((entry) => ({ label: entry.name, description: entry.cloned ? "cloned" : undefined })),
      { title: "Open canvas", placeHolder: `Canvases in ${env}` },
    );
    return pick ? { env, name: pick.label } : undefined;
  }

  /** Starts sync on the canvas, cloning it first if needed. Returns its folder. */
  async function ensureClonedAndSyncing(api: FusedApi, ref: CanvasRef): Promise<string> {
    try {
      return (await api.syncStart(ref.env, ref.name)).dir;
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      if (error.code === "owned") {
        // Another Fused Render syncs it; the folder is still there to open.
        void vscode.window.showWarningMessage(error.message);
        const cloned = await api.clone(ref.env, ref.name);
        if (typeof cloned.dir === "string") return cloned.dir;
        throw error;
      }
      if (error.code !== "not_cloned") throw error;
    }
    const cloned = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Cloning canvas ${ref.name}` },
      () => api.clone(ref.env, ref.name),
    );
    if (typeof cloned["error"] === "string") throw new Error(cloned["error"]);
    const started = await api.syncStart(ref.env, ref.name);
    return started.dir || (typeof cloned.dir === "string" ? cloned.dir : "");
  }

  command("fused.pull", async (arg?: unknown) => {
    const ref = targetCanvas(arg);
    const api = await fused.requireApi();
    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Pulling server changes into ${ref.name}` },
      () => api.pull(ref.env, ref.name),
    );
    void statusBar.poll();
    // `error` on this answer is the last publish's, not the pull's.
    if (result.ok === false) throw new Error(`Pull failed: ${result.pull_error ?? "the server gave no reason"}`);
    void vscode.window.showInformationMessage(`Pulled the server's version of ${ref.name}.`);
  });

  command("fused.publish", async (arg?: unknown) => {
    const ref = targetCanvas(arg);
    const api = await fused.requireApi();
    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Publishing ${ref.name}` },
      () => api.publish(ref.env, ref.name),
    );
    void statusBar.poll();
    const problem = typeof result["error"] === "string" ? result["error"] : undefined;
    if (problem || result["ok"] === false) {
      const choice = await vscode.window.showErrorMessage(`Publish failed${problem ? `: ${problem}` : "."}`, "Show sync log");
      if (choice) await vscode.commands.executeCommand("fused.showSyncLog", ref);
      return;
    }
    void vscode.window.showInformationMessage(`Published ${ref.name}.`);
  });

  command("fused.showSyncLog", async (arg?: unknown) => {
    const ref = targetCanvas(arg);
    const api = await fused.requireApi();
    const { events } = await api.syncLog(ref.env, ref.name, 0);
    output.info(`Sync log for ${ref.env}/${ref.name} (${events.length} events)`);
    for (const event of events) {
      const ms = event.ms == null ? "" : ` (${Math.round(event.ms)} ms)`;
      const line = `  ${clock(event.t)} ${event.leg} ${event.action}${ms}${event.detail ? `: ${event.detail}` : ""}`;
      if (event.ok) output.info(line);
      else output.error(line);
    }
    if (events.length === 0) output.info("  No sync events yet. Sync may not be running for this canvas.");
    output.show(true);
  });

  command("fused.syncMenu", async (arg?: unknown) => {
    const ref = targetCanvas(arg);
    const items: (vscode.QuickPickItem & { command: string })[] = [
      { label: "$(cloud-download) Pull server changes now", command: "fused.pull" },
      { label: "$(cloud-upload) Publish now", command: "fused.publish" },
      { label: "$(output) Show sync log", command: "fused.showSyncLog" },
      { label: "$(open-preview) Show canvas panel", command: "fused.showCanvasPanel" },
      { label: "$(link-external) Open canvas in browser", command: "fused.openInBrowser" },
    ];
    const pick = await vscode.window.showQuickPick(items, { title: `Sync: ${ref.name}`, placeHolder: "Sync actions" });
    if (pick) await vscode.commands.executeCommand(pick.command, ref);
  });

  // --- the parts other modules own ------------------------------------------

  registerCanvasPanel(context, fused);
  registerAgentTools(context, fused);

  // --- start -----------------------------------------------------------------

  computeState();
  await manager.activate();
  await refreshStatus();
  await session.detect();
  await showPanelIfAsked(context, session.activeCanvas());
}

/** Shows the canvas panel once after a folder opened by fused.openCanvas. */
async function showPanelIfAsked(context: vscode.ExtensionContext, active: ActiveCanvas | undefined): Promise<void> {
  const ask = context.globalState.get<{ dir: string; at: number }>(SHOW_PANEL_KEY);
  if (!ask || !active) return;
  if (Date.now() - ask.at > SHOW_PANEL_TTL_MS) {
    await context.globalState.update(SHOW_PANEL_KEY, undefined);
    return;
  }
  if (!samePath(ask.dir, active.dir)) return;
  await context.globalState.update(SHOW_PANEL_KEY, undefined);
  await vscode.commands.executeCommand("fused.showCanvasPanel", { env: active.env, name: active.name });
}

export async function deactivate(): Promise<void> {
  await server?.stopOwnServer();
  server = undefined;
}

function isSignedOut(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  return error.status === 401 || error.body?.["fix"] === "fused-login" || error.code === "signed_out";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function clock(t: number): string {
  const d = new Date(t * 1000);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

function sleep(ms: number, token: vscode.CancellationToken): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    const listener = token.onCancellationRequested(done);
    function done() {
      clearTimeout(timer);
      listener.dispose();
      resolve();
    }
  });
}
