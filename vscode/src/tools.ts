// The canvas tools in VS Code: language model tools for Copilot agent mode,
// the same tools as an MCP server definition, and the command that hands the
// MCP server to Claude Code through the clone's `.mcp.json`. The tools
// themselves live in canvasTools.ts, shared with the stdio server.
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { FusedContext } from "./context";
import { TOOL_DEFINITIONS, ToolInput, ToolResult, locateServer, runTool } from "./canvasTools";

/** The server's entry in `.mcp.json` and the label VS Code shows. */
const MCP_SERVER_NAME = "fused-canvas";
const MCP_LABEL = "Fused canvas tools";

const INVOCATION_MESSAGES: Record<string, string> = {
  fused_canvas_status: "Reading the canvas sync status",
  fused_canvas_structure: "Reading the canvas structure",
  fused_canvas_screenshot: "Drawing the canvas layout",
  fused_canvas_publish: "Publishing the canvas",
  fused_canvas_pull: "Pulling server changes into the canvas",
};

/** `LanguageModelDataPart` is newer than the VS Code API this extension
 *  targets: used for the layout picture where the running editor has it. */
interface DataPartClass {
  image(data: Uint8Array, mimeType: string): unknown;
}

function dataPartClass(): DataPartClass | undefined {
  const candidate = (vscode as unknown as { LanguageModelDataPart?: DataPartClass }).LanguageModelDataPart;
  return typeof candidate?.image === "function" ? candidate : undefined;
}

async function toLanguageModelResult(result: ToolResult): Promise<vscode.LanguageModelToolResult> {
  const content: unknown[] = [];
  for (const part of result.content) {
    if (part.type === "text") {
      content.push(new vscode.LanguageModelTextPart(part.text));
      continue;
    }
    const bytes = Buffer.from(part.data, "base64");
    const DataPart = dataPartClass();
    if (DataPart) {
      content.push(DataPart.image(bytes, part.mimeType));
    } else {
      // An editor without image results: leave the picture where a human (or
      // a file-reading tool) can open it. Outside the clone, so it never syncs.
      const file = path.join(os.tmpdir(), `fused-canvas-layout-${Date.now()}.png`);
      await fs.writeFile(file, bytes);
      content.push(new vscode.LanguageModelTextPart(`This editor cannot pass images to the model; the picture is saved at ${file}.`));
    }
  }
  const out = new vscode.LanguageModelToolResult([]);
  out.content = content;
  return out;
}

function confirmation(name: string, canvasName: string | undefined): vscode.LanguageModelToolConfirmationMessages | undefined {
  const which = canvasName ? `canvas ${canvasName}` : "the canvas";
  if (name === "fused_canvas_publish") {
    return {
      title: "Publish the canvas?",
      message: `Publish the local files of ${which} to Fused now. Others see the change on the canvas right away.`,
    };
  }
  if (name === "fused_canvas_pull") {
    return {
      title: "Pull server changes?",
      message: `Merge the server's version of ${which} into the local files now. Local edits are kept; where they cannot be merged, a backup copy of the folder is kept.`,
    };
  }
  return undefined;
}

function registerLanguageModelTools(context: vscode.ExtensionContext, fused: FusedContext): void {
  for (const definition of TOOL_DEFINITIONS) {
    const tool: vscode.LanguageModelTool<ToolInput> = {
      prepareInvocation(options) {
        const canvas = fused.activeCanvas();
        const focus = typeof options.input?.focus === "string" && options.input.focus ? ` framed on ${options.input.focus}` : "";
        return {
          invocationMessage: INVOCATION_MESSAGES[definition.name] + focus,
          confirmationMessages: confirmation(definition.name, canvas?.name),
        };
      },
      async invoke(options) {
        const canvas = fused.activeCanvas();
        if (!canvas) {
          throw new Error(
            "No Fused canvas is open in this workspace. Open a canvas clone folder (Fused: Open canvas) and try again.",
          );
        }
        // Rejects with a message fit for the model when no server can be reached.
        const api = await fused.requireApi();
        const result = await runTool(definition.name, api, canvas, options.input ?? {});
        if (result.isError) {
          // A thrown error is how VS Code marks a tool call as failed; the
          // text is what the model reads.
          throw new Error(result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n"));
        }
        return toLanguageModelResult(result);
      },
    };
    context.subscriptions.push(vscode.lm.registerTool(definition.name, tool));
  }
}

function serverScript(context: vscode.ExtensionContext): string {
  return context.asAbsolutePath(path.join("dist", "mcp-server.js"));
}

function registerMcpProvider(context: vscode.ExtensionContext, fused: FusedContext): void {
  const changed = new vscode.EventEmitter<void>();
  // Only a different canvas or server is a different definition; firing on
  // every sign-in change would make VS Code restart the server for nothing.
  const key = () => {
    const canvas = fused.activeCanvas();
    return canvas ? `${canvas.dir}\n${fused.api()?.baseUrl ?? ""}` : "";
  };
  let last = key();
  context.subscriptions.push(
    changed,
    fused.onDidChange(() => {
      const next = key();
      if (next !== last) {
        last = next;
        changed.fire();
      }
    }),
    vscode.lm.registerMcpServerDefinitionProvider("fused.canvasTools", {
      onDidChangeMcpServerDefinitions: changed.event,
      provideMcpServerDefinitions() {
        const canvas = fused.activeCanvas();
        if (!canvas) return [];
        const args = [serverScript(context), "--dir", canvas.dir];
        const api = fused.api();
        // The extension knows which server it attached to; without one yet,
        // the server finds Fused Render itself on each call.
        if (api) args.push("--url", api.baseUrl);
        const version = String((context.extension.packageJSON as { version?: unknown }).version ?? "");
        // process.execPath is the editor's own binary: this makes it run as Node.
        return [new vscode.McpStdioServerDefinition(MCP_LABEL, process.execPath, args, { ELECTRON_RUN_AS_NODE: "1" }, version)];
      },
    }),
  );
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `.mcp.json` with the fused-canvas entry merged in; every other server and
 *  key is kept as it was. Throws when the existing file is not a JSON object. */
export function mergeMcpConfig(existing: string | undefined, entry: JsonObject): string {
  let config: JsonObject = {};
  if (existing !== undefined && existing.trim()) {
    const parsed: unknown = JSON.parse(existing);
    if (!isObject(parsed)) throw new Error(".mcp.json does not hold a JSON object");
    config = parsed;
  }
  const servers = isObject(config["mcpServers"]) ? config["mcpServers"] : {};
  const previous = isObject(servers[MCP_SERVER_NAME]) ? servers[MCP_SERVER_NAME] : {};
  config["mcpServers"] = { ...servers, [MCP_SERVER_NAME]: { ...previous, ...entry } };
  return JSON.stringify(config, null, 2) + "\n";
}

/** The clone's `.fusedignore` names `.mcp.json`, so a publish never ships
 *  this machine's paths to the canvas. Fused Render only ever appends to the
 *  file, so the line stays. */
async function ignoreMcpConfig(dir: string): Promise<void> {
  const file = path.join(dir, ".fusedignore");
  let text = "";
  try {
    text = await fs.readFile(file, "utf8");
  } catch {
    text = "";
  }
  if (text.split(/\r?\n/).some((line) => line.trim() === ".mcp.json")) return;
  await fs.writeFile(file, text + (text && !text.endsWith("\n") ? "\n" : "") + ".mcp.json\n");
}

async function installAgentTools(context: vscode.ExtensionContext, fused: FusedContext): Promise<void> {
  const canvas = fused.activeCanvas();
  if (!canvas) {
    void vscode.window.showErrorMessage("Open a canvas clone folder first: the canvas tools are set up for the canvas open in this workspace.");
    return;
  }
  const script = serverScript(context);
  const args = [script, "--dir", canvas.dir];
  // The server finds Fused Render on its own (the canvas's sync lock, then
  // server.json). Only when that would land somewhere other than the server
  // this window uses is the address written down.
  const api = fused.api();
  let baked = false;
  if (api) {
    // As Claude Code would run it: without the address variables a process
    // started by Fused Render inherits.
    const env = { ...process.env, FUSED_RENDER_URL: undefined, FUSED_RENDER_ORIGIN: undefined };
    const found = await locateServer({ dir: canvas.dir, env });
    if (found.url.replace(/\/+$/, "") !== api.baseUrl) {
      args.push("--url", api.baseUrl);
      baked = true;
    }
  }
  const file = path.join(canvas.dir, ".mcp.json");
  let existing: string | undefined;
  try {
    existing = await fs.readFile(file, "utf8");
  } catch {
    existing = undefined;
  }
  let merged: string;
  try {
    merged = mergeMcpConfig(existing, { type: "stdio", command: "node", args });
  } catch (error) {
    void vscode.window.showErrorMessage(
      `${file} could not be read as JSON, so it was left as it is: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }
  try {
    await fs.writeFile(file, merged);
    await ignoreMcpConfig(canvas.dir);
  } catch (error) {
    void vscode.window.showErrorMessage(`Could not write ${file}: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  fused.output.info(`wrote the ${MCP_SERVER_NAME} server to ${file}${baked ? ` with --url ${api?.baseUrl}` : ""}`);
  const note = baked
    ? ` It is pinned to ${api?.baseUrl}; run this command again if Fused Render moves to another address.`
    : " It finds the running Fused Render by itself.";
  const choice = await vscode.window.showInformationMessage(
    `Canvas tools are set up for Claude Code in ${canvas.name}. Start Claude Code in ${canvas.dir} and approve the ${MCP_SERVER_NAME} server when it asks.${note} Node.js must be on the PATH.`,
    "Open .mcp.json",
  );
  if (choice) await vscode.window.showTextDocument(vscode.Uri.file(file));
}

export function registerAgentTools(context: vscode.ExtensionContext, fused: FusedContext): void {
  registerLanguageModelTools(context, fused);
  registerMcpProvider(context, fused);
  context.subscriptions.push(vscode.commands.registerCommand("fused.installAgentTools", () => installAgentTools(context, fused)));
}
