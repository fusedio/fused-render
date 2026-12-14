# Fused Canvas for VS Code (proof of concept)

Develop a Fused Workbench canvas without leaving VS Code: list and clone
canvases, edit the node files, see the canvas beside the code, and let the
sync engine publish each save. Fused Render runs in the background as the
engine; its window never needs to open.

![The canvas tree, a node file and the canvas panel in VS Code](docs/poc.png)

_The panel in this picture frames a stand-in page: no Fused account was
available where it was taken. Against a real server it frames the canvas page
that Fused Render serves._

## How it works

```
VS Code extension (TypeScript)                Fused Render (Python, loopback)
  canvas tree, commands, status bar  ──HTTP──▶  /api/canvases/*  (sync engine)
  canvas panel (webview)             ─iframe─▶  /canvases/<env>/<name>?embed=1
  agent tools (Copilot, MCP)         ──HTTP──▶  sync state, layout picture, publish
```

- **No second sync engine.** The extension drives the routes the Fused Render
  canvas page already uses (`fused_render/canvases.py`). Merge rules, leases
  and the publish guard are the server's.
- **The canvas panel frames Fused Render's own canvas page**, which in turn
  frames the hosted workbench. The workbench accepts its sign-in token only
  from a loopback parent, and a webview is not one; the Fused Render page is.
- **Agent tools have one implementation** (`src/canvasTools.ts`) reached two
  ways: VS Code language model tools for Copilot, and a stdio MCP server
  (`dist/mcp-server.js`) for Claude Code and other MCP clients.

| File | What it holds |
|---|---|
| `src/server.ts` | Finds a running Fused Render, or starts `fused-render serve --no-browser` |
| `src/session.ts` | Which canvas the workspace folder is; keeps its sync running |
| `src/canvasTree.ts`, `src/syncStatus.ts` | The Canvases view and the status bar item |
| `src/canvasPanel.ts` | The canvas webview |
| `src/canvasTools.ts`, `src/tools.ts`, `src/mcp/server.ts` | The agent tools |
| `src/api.ts` | HTTP client for the canvas routes |

## Try it

Needs a Fused Render server: the desktop app running, or `fused-render[all]`
installed so the extension can start one.

```bash
cd vscode
npm install
npm run build
```

Then open this folder in VS Code and press F5 ("Run Extension"), or:

```bash
code --extensionDevelopmentPath="$PWD"
```

1. Open the Fused view in the activity bar. Turn on Fused Workbench and sign
   in when it asks.
2. Click a canvas. It is cloned and its folder opens; the canvas panel opens
   beside the editor.
3. Edit a node file and save. The status bar item shows the publish.
4. For Claude Code, run "Fused: Set up canvas tools for Claude Code" once per
   canvas folder. Copilot sees the tools without setup.

Settings: `fused.serverUrl` (use a specific server), `fused.serverCommand`
(how to start one), `fused.environment`.

## Tests

```bash
npm run typecheck
npm test
```

The tests drive the built MCP server over stdio against a stand-in HTTP
server.

## Not done yet

- Remote VS Code (SSH, Codespaces): the canvas page arrives through a
  forwarded address, and the server's WebSocket origin check refuses it.
- Validation results as editor diagnostics.
- Holding publishes while a Copilot or Cursor turn is running (Fused Render
  does this for Claude Code through its hooks).
- Packaging and publishing to the marketplace.
- A canvas opened in a new window uses the first window's server and loses it
  when that window closes.
- The Claude Code setup stores the path of the installed extension version, so
  it has to be run again after the extension updates.
- Copilot sees each tool twice, once as a language model tool and once through
  the MCP definition; one of the two should go.
