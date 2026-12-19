// The status bar item for the active canvas's sync. It polls sync/state
// every ~2 s while a canvas is active and also takes the states the events
// socket pushes. Wording follows the canvas page's sync strip
// (frontend/src/apps/canvases/sync-state.ts): the worst leg wins.
import * as vscode from "vscode";
import { ApiError, type SyncState } from "./api";
import type { FusedContext } from "./context";
import type { CanvasSession } from "./session";

const POLL_MS = 2_000;

export interface SyncView {
  icon: string;
  text: string;
  level: "ok" | "warn" | "error";
  detail?: string;
}

export class SyncStatusBar implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem("fused.sync", vscode.StatusBarAlignment.Left, 50);
  private timer: NodeJS.Timeout | undefined;
  private state: SyncState | undefined;
  private polling = false;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly fused: FusedContext,
    private readonly session: CanvasSession,
  ) {
    this.item.name = "Fused canvas sync";
    this.item.command = "fused.syncMenu";
    this.disposables.push(
      this.item,
      fused.onDidChange(() => this.update()),
      session.onDidState((state) => {
        if (state.name === fused.activeCanvas()?.name) {
          this.state = state;
          this.render();
        }
      }),
    );
    this.update();
  }

  /** The last state read for the active canvas. */
  lastState(): SyncState | undefined {
    return this.state;
  }

  /** Starts or stops polling to match whether a canvas is active. */
  private update(): void {
    const canvas = this.fused.activeCanvas();
    if (!canvas) {
      if (this.timer) clearInterval(this.timer);
      this.timer = undefined;
      this.state = undefined;
      this.item.hide();
      return;
    }
    if (this.state && this.state.name !== canvas.name) this.state = undefined;
    if (!this.timer) this.timer = setInterval(() => void this.poll(), POLL_MS);
    void this.poll();
    this.render();
    this.item.show();
  }

  /** Reads the state now (after a pull or publish, say). */
  async poll(): Promise<void> {
    const canvas = this.fused.activeCanvas();
    const api = this.fused.api();
    if (!canvas || !api || this.polling) {
      this.render();
      return;
    }
    this.polling = true;
    try {
      this.state = await api.syncState(canvas.env, canvas.name);
      this.session.noteState(this.state);
    } catch (error) {
      if (!(error instanceof ApiError)) this.state = undefined;
    } finally {
      this.polling = false;
    }
    this.render();
  }

  private render(): void {
    const canvas = this.fused.activeCanvas();
    if (!canvas) return;
    const view = this.view();
    this.item.text = `$(${view.icon}) ${view.text}`;
    this.item.backgroundColor =
      view.level === "error"
        ? new vscode.ThemeColor("statusBarItem.errorBackground")
        : view.level === "warn"
          ? new vscode.ThemeColor("statusBarItem.warningBackground")
          : undefined;

    const tooltip = new vscode.MarkdownString(undefined, true);
    tooltip.appendMarkdown(`**${canvas.name}** in ${canvas.env}\n\n`);
    tooltip.appendText(view.detail ?? view.text);
    const state = this.state;
    const lease = state?.lease;
    if (lease && !lease.mine && lease.owner) {
      tooltip.appendMarkdown("\n\n");
      tooltip.appendText(`Checked out by ${lease.owner}${lease.lease_until ? ` until ${new Date(lease.lease_until).toLocaleTimeString()}` : ""}`);
    }
    if (state?.error_detail?.length) {
      tooltip.appendMarkdown("\n\n");
      tooltip.appendCodeblock(state.error_detail.slice(-20).join("\n"), "text");
    }
    tooltip.appendMarkdown("\n\nClick for sync actions");
    this.item.tooltip = tooltip;
  }

  private view(): SyncView {
    if (!this.fused.api()) return { icon: "debug-disconnect", text: "Fused Render not running", level: "warn" };
    const problem = this.session.syncProblem();
    if (problem) {
      if (problem.code === "owned") {
        const owner = problem.owner;
        return {
          icon: "lock",
          text: "Synced elsewhere",
          level: "warn",
          detail: owner?.pid
            ? `Another Fused Render (pid ${owner.pid}, port ${owner.port}) is syncing this canvas. Close it there to sync here.`
            : problem.message,
        };
      }
      if (problem.code === "signed_out") return { icon: "account", text: "Signed out", level: "warn", detail: problem.message };
      return { icon: "error", text: "Sync not started", level: "error", detail: problem.message };
    }
    const state = this.state;
    if (!state) return { icon: "sync", text: "Fused", level: "ok", detail: "Reading sync state…" };
    return describeState(state);
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    for (const d of this.disposables) d.dispose();
  }
}

/** The status bar's reading of a sync state. Exported for the menu and tools. */
export function describeState(state: SyncState): SyncView {
  const legs = state.legs;
  const push = legs.disk_to_server as SyncState["legs"]["disk_to_server"] & { last_push_at?: number | null };
  const server = legs.server_to_disk as SyncState["legs"]["server_to_disk"] & { reason?: string | null; owner?: string | null };
  const reason = (leg: { [key: string]: unknown }) => (typeof leg["reason"] === "string" ? (leg["reason"] as string) : undefined);

  if (push.state === "error") return { icon: "error", text: "Publish failed", level: "error", detail: reason(push) ?? "Publishing failed" };
  if (server.state === "error") {
    return { icon: "error", text: "Pull failed", level: "error", detail: reason(server) ?? "Pulling server changes failed" };
  }
  for (const leg of [legs.embed_to_disk, legs.disk_to_embed]) {
    if (leg.state === "error") return { icon: "error", text: "Sync failed", level: "error", detail: reason(leg) ?? "Sync failed" };
  }
  if (server.state === "leased") {
    const who = server.owner ?? state.lease?.owner ?? "another editor";
    return { icon: "lock", text: "Held", level: "warn", detail: reason(server) ?? `Checked out by ${who}; publishing is held` };
  }
  if (push.state === "held") return { icon: "debug-pause", text: "Held", level: "warn", detail: reason(push) ?? "Publishing is held" };
  if (server.state === "stale") {
    return { icon: "cloud-download", text: "Server changes waiting", level: "warn", detail: reason(server) ?? "The server has changes to pull" };
  }
  if (state.watching === false || state.watcher_epoch == null) {
    return { icon: "circle-slash", text: "Not syncing", level: "warn", detail: "No sync is running for this canvas; starting it" };
  }
  if (push.state === "pushing" || push.state === "pending") {
    return { icon: "sync~spin", text: "Publishing", level: "ok", detail: reason(push) ?? "Publishing local edits" };
  }
  if (server.state === "pulling") return { icon: "sync~spin", text: "Pulling", level: "ok", detail: "Pulling server changes" };
  if (server.state === "merged") return { icon: "check", text: "Synced", level: "ok", detail: "Merged server changes" };
  const at = typeof push.last_push_at === "number" ? push.last_push_at : null;
  return {
    icon: "check",
    text: "Synced",
    level: "ok",
    detail: at ? `Published ${formatAge(Date.now() - at * 1000)} ago` : "In sync",
  };
}

function formatAge(ms: number): string {
  const v = Math.max(0, ms);
  if (v < 60_000) return `${Math.floor(v / 1000)} s`;
  if (v < 3_600_000) return `${Math.floor(v / 60_000)} min`;
  return `${Math.floor(v / 3_600_000)} h`;
}
