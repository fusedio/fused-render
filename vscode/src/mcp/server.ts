// A minimal Model Context Protocol server over stdio, exposing the canvas
// tools (src/canvasTools.ts) to Claude Code, VS Code and any other MCP client.
// No dependencies: newline-delimited JSON-RPC 2.0 on stdin/stdout.
//
//   node dist/mcp-server.js [--dir <canvas clone>] [--url <fused-render origin>]
//
// stdout carries protocol messages only; anything else would corrupt the
// stream, so logs go to stderr.
import * as readline from "node:readline";
import { FusedApi } from "../api";
import {
  TOOL_DEFINITIONS,
  ToolResult,
  describeError,
  isUnreachable,
  locateServer,
  notACloneMessage,
  resolveCanvas,
  runTool,
  unreachableMessage,
} from "../canvasTools";

const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_INFO = { name: "fused-canvas", title: "Fused canvas tools", version: "0.0.1" };

interface Options {
  url?: string;
  dir: string;
}

function parseArgs(argv: string[]): Options {
  const options: Options = { dir: process.cwd() };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [flag, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    const value = () => inline ?? argv[++i];
    if (flag === "--url") options.url = value();
    else if (flag === "--dir") options.dir = value() ?? options.dir;
  }
  return options;
}

type Id = string | number | null;

interface Request {
  jsonrpc?: string;
  id?: Id;
  method?: unknown;
  params?: unknown;
}

function log(message: string): void {
  process.stderr.write(`[fused-canvas] ${message}\n`);
}

function send(message: object): void {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function errorResponse(id: Id, code: number, message: string): object {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

class CanvasToolServer {
  constructor(private readonly options: Options) {}

  async handle(request: Request): Promise<object | null> {
    if (typeof request !== "object" || request === null) return errorResponse(null, -32600, "Invalid request");
    const isNotification = request.id === undefined;
    const id: Id = request.id ?? null;
    if (typeof request.method !== "string") {
      return isNotification ? null : errorResponse(id, -32600, "Invalid request");
    }
    const params = request.params && typeof request.params === "object" ? (request.params as Record<string, unknown>) : {};
    switch (request.method) {
      case "initialize": {
        const asked = typeof params["protocolVersion"] === "string" ? (params["protocolVersion"] as string) : "";
        const protocolVersion = SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[0];
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
            instructions:
              "Tools for the Fused Workbench canvas cloned in this folder. Read fused_canvas_structure before editing, " +
              "check fused_canvas_status after editing, and publish with fused_canvas_publish, never with 'fused canvas push'.",
          },
        };
      }
      case "notifications/initialized":
      case "notifications/cancelled":
        return null;
      case "ping":
        return isNotification ? null : { jsonrpc: "2.0", id, result: {} };
      case "tools/list":
        return { jsonrpc: "2.0", id, result: { tools: TOOL_DEFINITIONS } };
      case "tools/call": {
        const name = params["name"];
        if (typeof name !== "string" || !TOOL_DEFINITIONS.some((tool) => tool.name === name)) {
          return errorResponse(id, -32602, `Unknown tool: ${String(name)}`);
        }
        const args = params["arguments"] && typeof params["arguments"] === "object" ? (params["arguments"] as Record<string, unknown>) : {};
        const result = await this.call(name, args);
        return { jsonrpc: "2.0", id, result };
      }
      default:
        return isNotification ? null : errorResponse(id, -32601, `Method not found: ${request.method}`);
    }
  }

  /** Server and canvas are resolved on every call, so a Fused Render that
   *  starts (or moves to another port) after this process does still works. */
  private async call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const location = await locateServer({ url: this.options.url, dir: this.options.dir });
    const api = new FusedApi(location.url);
    let canvas;
    try {
      canvas = await resolveCanvas(api, this.options.dir);
    } catch (error) {
      if (isUnreachable(error)) {
        const hint = location.source === "default" ? " No running Fused Render was found, so the default address was tried." : "";
        return { content: [{ type: "text", text: unreachableMessage(location.url) + hint }], isError: true };
      }
      return { content: [{ type: "text", text: describeError(error, location.url) }], isError: true };
    }
    if (!canvas) return { content: [{ type: "text", text: notACloneMessage(this.options.dir) }], isError: true };
    return runTool(name, api, canvas, args);
  }
}

function main(): void {
  // A stray console.log from anywhere would corrupt the protocol stream.
  console.log = console.error;
  console.info = console.error;
  const options = parseArgs(process.argv.slice(2));
  const server = new CanvasToolServer(options);
  log(`serving canvas tools for ${options.dir}${options.url ? ` via ${options.url}` : ""}`);

  const pending = new Set<Promise<void>>();
  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on("line", (line) => {
    if (!line.trim()) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      send(errorResponse(null, -32700, "Parse error"));
      return;
    }
    const work = (async () => {
      if (Array.isArray(message)) {
        const answers = (await Promise.all(message.map((m) => server.handle(m as Request)))).filter((a) => a !== null);
        if (answers.length) send(answers);
        return;
      }
      const answer = await server.handle(message as Request);
      if (answer) send(answer);
    })().catch((error: unknown) => {
      log(`request failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      const id = message && typeof message === "object" && "id" in message ? ((message as Request).id ?? null) : null;
      if (id !== null) send(errorResponse(id, -32603, "Internal error"));
    });
    pending.add(work);
    void work.finally(() => pending.delete(work));
  });
  // The client closing stdin ends the session; answers already being worked
  // out are still sent.
  input.on("close", () => {
    void Promise.allSettled([...pending]).then(() => process.exit(0));
  });
}

main();
