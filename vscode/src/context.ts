// What the extension's parts share: which server it talks to and which canvas
// the open workspace is. src/extension.ts builds the one instance; the canvas
// panel and the agent tools only read it.
import type * as vscode from "vscode";
import type { FusedApi } from "./api";

/** One canvas: its name within one Fused environment. */
export interface CanvasRef {
  env: string;
  name: string;
}

/** The canvas a workspace folder is a clone of. */
export interface ActiveCanvas extends CanvasRef {
  /** Absolute path of the clone folder. */
  dir: string;
}

export interface FusedContext {
  readonly output: vscode.LogOutputChannel;

  /** The client for the running server, or undefined while there is none. */
  api(): FusedApi | undefined;

  /** The client, attaching to or starting a server first. Rejects with a
   *  message fit to show the user when no server can be reached. */
  requireApi(): Promise<FusedApi>;

  /** The canvas a workspace folder is a clone of, or undefined. */
  activeCanvas(): ActiveCanvas | undefined;

  /** Fires when the server, the sign-in or the active canvas changes. */
  readonly onDidChange: vscode.Event<void>;
}

/** Commands that act on one canvas accept a `CanvasRef`, a tree item carrying
 *  one as `canvas`, or nothing (then: the active canvas). */
export function canvasArgument(arg: unknown, fused: FusedContext): CanvasRef | undefined {
  const candidate = arg && typeof arg === "object" && "canvas" in arg ? (arg as { canvas: unknown }).canvas : arg;
  if (candidate && typeof candidate === "object") {
    const { env, name } = candidate as Partial<CanvasRef>;
    if (typeof env === "string" && typeof name === "string") return { env, name };
  }
  return fused.activeCanvas();
}
