// The canvas panel: a webview beside the code that frames Fused Render's own
// canvas page in embed mode (`/canvases/<env>/<name>?embed=1`). The hosted
// workbench only speaks its embed protocol to a loopback parent, so the panel
// never frames the workbench itself: webview → Fused Render page → workbench.
//
// Selection follows both ways through the page's host bridge
// (frontend/src/apps/canvases/host-bridge.ts): the page posts
// `fused-host-selection` { udfName, file } to this webview on every change of
// its node, and takes `fused-host-select` { udfName }. A node picked on the
// canvas opens its file beside the panel; a clone file made the active
// editor selects its node on the canvas.
import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import type { FusedApi } from "./api";
import { canvasArgument, type CanvasRef, type FusedContext } from "./context";

const VIEW_TYPE = "fused.canvasPanel";

// An iframe reports no load error, so a frame that has not fired `load` by
// then is shown as not loading. A first open of a big canvas can be slow, so
// this is generous; the fallback hides again if the frame loads later.
const LOAD_TIMEOUT_MS = 20_000;

// The extensions a node's file may have in a clone (UDFs and widgets).
const NODE_FILE_EXTENSIONS = new Set([".py", ".json", ".md", ".html"]);

/** What the webview keeps across a window reload (`vscode.setState`). */
interface PanelState {
  env: string;
  name: string;
}

/** Webview → extension. */
type FromWebview =
  | { type: "selection"; udfName: string | null; file: string | null }
  | { type: "openInBrowser" }
  | { type: "retry" }
  | { type: "startServer" };

const keyOf = (ref: CanvasRef): string => `${ref.env}\u0000${ref.name}`;

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** JSON for an inline script: `<` escaped so no value can close the tag. */
function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

function isPanelState(value: unknown): value is PanelState {
  if (!value || typeof value !== "object") return false;
  const { env, name } = value as Partial<PanelState>;
  return typeof env === "string" && typeof name === "string" && !!env && !!name;
}

/** The page address and origin as the webview must use them. Under remote
 *  VS Code (SSH, Codespaces) the server runs beside the extension host, and
 *  asExternalUri forwards its port to where the webview runs. The page's sync
 *  WebSocket is then only accepted when the forward keeps a loopback Host
 *  (`ws_origin_ok` in fused_render/server/common.py refuses any other host),
 *  so a forward through a public address (Codespaces in a browser) is not
 *  expected to sync yet. */
async function externalAddress(api: FusedApi, ref: CanvasRef): Promise<{ origin: string; pageUrl: string }> {
  const external = await vscode.env.asExternalUri(vscode.Uri.parse(api.baseUrl));
  const origin = `${external.scheme}://${external.authority}`;
  const pageUrl = origin + api.canvasPageUrl(ref.env, ref.name, true).slice(api.baseUrl.length);
  return { origin, pageUrl };
}

class CanvasPanel {
  /** The server origin the frame was last built for; undefined while the
   *  panel shows that no server is reachable. */
  private origin: string | undefined;
  /** The node the canvas last said it stands on, or that this extension
   *  last asked for: an editor change to the same node is not sent back. */
  private selection: string | null = null;
  private cloneDirCache: string | undefined;
  private renderSeq = 0;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    readonly panel: vscode.WebviewPanel,
    readonly ref: CanvasRef,
    private readonly fused: FusedContext,
    onDispose: () => void,
  ) {
    panel.webview.options = { enableScripts: true, localResourceRoots: [] };
    this.disposables.push(
      panel.webview.onDidReceiveMessage((message: FromWebview) => {
        this.onMessage(message).catch((error) => this.fused.output.warn(`Canvas panel: ${String(error)}`));
      }),
      panel.onDidDispose(() => {
        onDispose();
        for (const d of this.disposables) d.dispose();
      }),
    );
  }

  /** Builds the HTML for the server running now. `force` rebuilds even when
   *  the origin is unchanged (a retry, a reveal after a failed load). */
  async render(force = true): Promise<void> {
    const seq = ++this.renderSeq;
    const api = this.fused.api();
    let address: { origin: string; pageUrl: string } | undefined;
    if (api) {
      try {
        await api.health();
        address = await externalAddress(api, this.ref);
      } catch (error) {
        this.fused.output.warn(`Canvas panel: Fused Render at ${api.baseUrl} did not answer: ${String(error)}`);
      }
    }
    // A newer render started while this one waited.
    if (seq !== this.renderSeq) return;
    if (!force && address?.origin === this.origin) return;
    this.origin = address?.origin;
    this.cloneDirCache = undefined;
    this.selection = null;
    this.panel.webview.html = address
      ? frameHtml(this.ref, address.origin, address.pageUrl)
      : unavailableHtml(this.ref);
  }

  /** Called when the server, sign-in or active canvas changed. */
  async refresh(): Promise<void> {
    this.cloneDirCache = undefined;
    await this.render(false);
  }

  private async onMessage(message: FromWebview): Promise<void> {
    switch (message?.type) {
      case "selection":
        await this.followCanvasSelection(message.udfName, message.file);
        return;
      case "openInBrowser":
        await vscode.commands.executeCommand("fused.openInBrowser", this.ref);
        return;
      case "retry":
        await this.render(true);
        return;
      case "startServer":
        try {
          await this.fused.requireApi();
        } catch (error) {
          void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
        }
        await this.render(true);
        return;
    }
  }

  /** The clone folder of this panel's canvas, or undefined when it is not
   *  known (no server, or the environment's folder is not reported). */
  async cloneDir(): Promise<string | undefined> {
    if (this.cloneDirCache) return this.cloneDirCache;
    const active = this.fused.activeCanvas();
    if (active && active.env === this.ref.env && active.name === this.ref.name) {
      this.cloneDirCache = active.dir;
      return active.dir;
    }
    const api = this.fused.api();
    if (!api) return undefined;
    try {
      const root = (await api.status(this.ref.env)).envs[this.ref.env]?.canvases_dir;
      if (typeof root === "string" && root) this.cloneDirCache = path.join(root, this.ref.name);
    } catch (error) {
      this.fused.output.warn(`Canvas panel: could not read the clone folder of ${this.ref.name}: ${String(error)}`);
    }
    return this.cloneDirCache;
  }

  /** Canvas → editor: open the selected node's file beside the panel. */
  private async followCanvasSelection(udfName: string | null, file: string | null): Promise<void> {
    this.selection = udfName;
    // A deselect leaves the editors alone; a file named with a path is not a
    // node file of this clone.
    if (!udfName || !file || file !== path.basename(file)) return;
    if (!NODE_FILE_EXTENSIONS.has(path.extname(file).toLowerCase())) return;
    const dir = await this.cloneDir();
    if (!dir) return;
    const target = path.join(dir, file);
    const active = vscode.window.activeTextEditor?.document.uri;
    if (active?.scheme === "file" && path.normalize(active.fsPath) === path.normalize(target)) return;
    try {
      await fs.stat(target);
    } catch {
      // A node just added on the canvas reaches disk with the next snapshot;
      // the next selection change opens it.
      return;
    }
    await vscode.window.showTextDocument(vscode.Uri.file(target), {
      viewColumn: this.columnBeside(),
      preserveFocus: true,
      preview: true,
    });
  }

  /** Editor → canvas: select the node whose file `fsPath` is, if it is one. */
  async followEditor(fsPath: string): Promise<void> {
    if (this.origin === undefined) return;
    const dir = await this.cloneDir();
    if (!dir || path.normalize(path.dirname(fsPath)) !== path.normalize(dir)) return;
    const ext = path.extname(fsPath).toLowerCase();
    if (!NODE_FILE_EXTENSIONS.has(ext)) return;
    const udfName = path.basename(fsPath, path.extname(fsPath));
    if (!udfName || udfName === this.selection) return;
    this.selection = udfName;
    void this.panel.webview.postMessage({ type: "select", udfName });
  }

  /** The editor column beside the panel: a column already showing a text
   *  editor, else the one to the panel's left, else a new one beside it. */
  private columnBeside(): vscode.ViewColumn {
    const own = this.panel.viewColumn;
    const other = vscode.window.visibleTextEditors.find((e) => e.viewColumn !== undefined && e.viewColumn !== own);
    if (other?.viewColumn !== undefined) return other.viewColumn;
    if (own !== undefined && own > vscode.ViewColumn.One) return own - 1;
    return vscode.ViewColumn.Beside;
  }
}

const BASE_STYLE = `
  html, body { margin: 0; padding: 0; height: 100%; overflow: hidden;
    background: var(--vscode-editor-background); color: var(--vscode-foreground);
    font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); }
  .notice { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center;
    justify-content: center; gap: 12px; padding: 24px; text-align: center; box-sizing: border-box; }
  .notice p { margin: 0; max-width: 44em; line-height: 1.5; }
  .muted { color: var(--vscode-descriptionForeground); }
  .actions { display: flex; gap: 8px; }
  button { font: inherit; padding: 4px 12px; border: 1px solid var(--vscode-button-border, transparent);
    border-radius: 2px; cursor: pointer; color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
  button:hover { background: var(--vscode-button-hoverBackground); }
  button.secondary { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
  button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
`;

function frameHtml(ref: CanvasRef, origin: string, pageUrl: string): string {
  const nonce = randomBytes(16).toString("base64");
  const state: PanelState = { env: ref.env, name: ref.name };
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src ${escapeHtml(origin)}; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Canvas: ${escapeHtml(ref.name)}</title>
<style>${BASE_STYLE}
  iframe { display: block; width: 100%; height: 100%; border: 0; background: var(--vscode-editor-background); }
  #fallback { display: none; background: var(--vscode-editor-background); }
  body.failed #fallback { display: flex; }
  body.failed iframe { visibility: hidden; }
</style>
</head>
<body>
<iframe id="canvas" src="${escapeHtml(pageUrl)}" title="Canvas ${escapeHtml(ref.name)}"
  allow="clipboard-read; clipboard-write"></iframe>
<div id="fallback" class="notice" role="alert">
  <p>The canvas page has not loaded from Fused Render at ${escapeHtml(origin)}.</p>
  <p class="muted">The server may be busy or unreachable from this window. You can keep waiting, retry, or open the canvas in your browser.</p>
  <div class="actions">
    <button id="open">Open in browser</button>
    <button id="retry" class="secondary">Retry</button>
  </div>
</div>
<script nonce="${nonce}">
(function () {
  const vscode = acquireVsCodeApi();
  vscode.setState(${scriptJson(state)});
  const ORIGIN = ${scriptJson(origin)};
  const frame = document.getElementById("canvas");
  // Only a frame that never finishes loading is caught here: a refused
  // connection or an HTTP error page still fires "load", and a page that
  // loads but fails inside is not seen at all.
  const timer = setTimeout(function () { document.body.classList.add("failed"); }, ${LOAD_TIMEOUT_MS});
  frame.addEventListener("load", function () {
    clearTimeout(timer);
    document.body.classList.remove("failed");
  });
  document.getElementById("open").addEventListener("click", function () {
    vscode.postMessage({ type: "openInBrowser" });
  });
  document.getElementById("retry").addEventListener("click", function () {
    vscode.postMessage({ type: "retry" });
  });
  window.addEventListener("message", function (event) {
    const data = event.data;
    if (!data || typeof data !== "object") return;
    if (event.source === frame.contentWindow) {
      // The canvas page, and only from the server's own origin.
      if (event.origin !== ORIGIN || data.type !== "fused-host-selection") return;
      vscode.postMessage({
        type: "selection",
        udfName: typeof data.udfName === "string" ? data.udfName : null,
        file: typeof data.file === "string" ? data.file : null,
      });
      return;
    }
    // The extension, whose messages arrive from this document's own origin; a
    // frame nested in the canvas page has another.
    if (event.origin !== window.origin) return;
    if (data.type === "select" && frame.contentWindow) {
      frame.contentWindow.postMessage({ type: "fused-host-select", udfName: data.udfName }, ORIGIN);
    }
  });
})();
</script>
</body>
</html>`;
}

function unavailableHtml(ref: CanvasRef): string {
  const nonce = randomBytes(16).toString("base64");
  const state: PanelState = { env: ref.env, name: ref.name };
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<title>Canvas: ${escapeHtml(ref.name)}</title>
<style>${BASE_STYLE}</style>
</head>
<body>
<div class="notice" role="status">
  <p>Fused Render is not running, so the canvas ${escapeHtml(ref.name)} cannot be shown.</p>
  <p class="muted">The panel loads the canvas as soon as the server is back.</p>
  <div class="actions">
    <button id="start">Start Fused Render</button>
  </div>
</div>
<script nonce="${nonce}">
(function () {
  const vscode = acquireVsCodeApi();
  vscode.setState(${scriptJson(state)});
  document.getElementById("start").addEventListener("click", function () {
    vscode.postMessage({ type: "startServer" });
  });
})();
</script>
</body>
</html>`;
}

export function registerCanvasPanel(context: vscode.ExtensionContext, fused: FusedContext): void {
  const panels = new Map<string, CanvasPanel>();

  const adopt = (panel: vscode.WebviewPanel, ref: CanvasRef): CanvasPanel => {
    const key = keyOf(ref);
    const entry = new CanvasPanel(panel, ref, fused, () => {
      if (panels.get(key) === entry) panels.delete(key);
    });
    panels.set(key, entry);
    return entry;
  };

  const show = async (arg: unknown): Promise<void> => {
    const ref = canvasArgument(arg, fused);
    if (!ref) {
      void vscode.window.showInformationMessage(
        "Pick a canvas in the Canvases view, or open a folder that is a clone of one, to show its panel.",
      );
      return;
    }
    const existing = panels.get(keyOf(ref));
    if (existing) {
      existing.panel.reveal();
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      VIEW_TYPE,
      `Canvas: ${ref.name}`,
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false },
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] },
    );
    const entry = adopt(panel, ref);
    try {
      await fused.requireApi();
    } catch (error) {
      void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
    }
    await entry.render(true);
  };

  const openInBrowser = async (arg: unknown): Promise<void> => {
    const ref = canvasArgument(arg, fused);
    if (!ref) {
      void vscode.window.showInformationMessage(
        "Pick a canvas in the Canvases view, or open a folder that is a clone of one, to open it in the browser.",
      );
      return;
    }
    let api: FusedApi;
    try {
      api = await fused.requireApi();
    } catch (error) {
      void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
      return;
    }
    // openExternal forwards a loopback port itself under remote VS Code.
    await vscode.env.openExternal(vscode.Uri.parse(api.canvasPageUrl(ref.env, ref.name, false)));
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("fused.showCanvasPanel", show),
    vscode.commands.registerCommand("fused.openInBrowser", openInBrowser),
    // After a window reload: the server may be on another port now, so the
    // HTML is built afresh from the current server, never the saved one.
    vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, {
      async deserializeWebviewPanel(panel: vscode.WebviewPanel, state: unknown): Promise<void> {
        if (!isPanelState(state)) {
          panel.dispose();
          return;
        }
        const ref = { env: state.env, name: state.name };
        if (panels.has(keyOf(ref))) {
          panel.dispose();
          return;
        }
        panel.title = `Canvas: ${ref.name}`;
        await adopt(panel, ref).render(true);
      },
    }),
    fused.onDidChange(() => {
      for (const entry of panels.values()) void entry.refresh();
    }),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      const uri = editor?.document.uri;
      if (!uri || uri.scheme !== "file") return;
      for (const entry of panels.values()) void entry.followEditor(uri.fsPath);
    }),
    // Panels are not disposed with the extension: a window reload must leave
    // them for the serializer above to restore.
  );
}
