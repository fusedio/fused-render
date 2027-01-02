// The "Canvases" view: the current environment's canvases, cloned ones first.
import * as vscode from "vscode";
import type { CanvasEntry } from "./api";
import type { CanvasRef, FusedContext } from "./context";

export class CanvasItem extends vscode.TreeItem {
  constructor(
    readonly canvas: CanvasRef,
    entry: CanvasEntry,
    isActive: boolean,
  ) {
    super(entry.name, vscode.TreeItemCollapsibleState.None);
    const parts: string[] = [];
    if (typeof entry.n_udfs === "number") parts.push(entry.n_udfs === 1 ? "1 node" : `${entry.n_udfs} nodes`);
    if (entry.cloned) parts.push("cloned");
    if (isActive) parts.push("open here");
    this.description = parts.join(" · ");
    this.contextValue = entry.cloned ? "canvas-cloned" : "canvas";
    this.iconPath = new vscode.ThemeIcon(isActive ? "folder-active" : entry.cloned ? "folder" : "cloud");
    const updated = entry.updated_at ? `\nUpdated ${new Date(entry.updated_at * 1000).toLocaleString()}` : "";
    this.tooltip = `${entry.name} (${canvas.env})${entry.cloned ? "\nCloned to this computer" : ""}${updated}`;
    this.command = { command: "fused.openCanvas", title: "Open canvas", arguments: [canvas] };
  }
}

/** A row that says why there is nothing to list. */
class MessageItem extends vscode.TreeItem {
  constructor(message: string, detail?: string) {
    super(message, vscode.TreeItemCollapsibleState.None);
    this.description = detail;
    this.tooltip = detail ? `${message}\n${detail}` : message;
    this.iconPath = new vscode.ThemeIcon("warning");
  }
}

export interface CanvasTreeOptions {
  /** The environment whose canvases to list. */
  environment(): string | undefined;
  /** Whether listing makes sense now (a server and a sign-in). */
  ready(): boolean;
  /** Reports a failed list (the caller flips to signed-out when it says so). */
  onError(error: unknown): void;
}

export class CanvasTreeProvider implements vscode.TreeDataProvider<vscode.TreeItem>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  private fresh = false;
  readonly onDidChangeTreeData = this.changed.event;

  constructor(
    private readonly fused: FusedContext,
    private readonly options: CanvasTreeOptions,
  ) {}

  /** `fresh` asks the server to re-read the list instead of its cache. */
  refresh(fresh = false): void {
    this.fresh ||= fresh;
    this.changed.fire();
  }

  getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: vscode.TreeItem): Promise<vscode.TreeItem[]> {
    if (element) return [];
    const api = this.fused.api();
    const env = this.options.environment();
    // The view's welcome content covers no server and signed out.
    if (!api || !env || !this.options.ready()) return [];
    const fresh = this.fresh;
    this.fresh = false;
    let entries: CanvasEntry[];
    try {
      entries = await api.list(env, fresh);
    } catch (error) {
      this.options.onError(error);
      return [new MessageItem("Could not list canvases", error instanceof Error ? error.message : String(error))];
    }
    if (entries.length === 0) return [new MessageItem(`No canvases in ${env}`)];
    const active = this.fused.activeCanvas();
    // Stable sort: the server's order is kept within each group.
    const sorted = [...entries].sort((a, b) => Number(b.cloned) - Number(a.cloned));
    return sorted.map(
      (entry) => new CanvasItem({ env, name: entry.name }, entry, active?.env === env && active.name === entry.name),
    );
  }

  dispose(): void {
    this.changed.dispose();
  }
}
