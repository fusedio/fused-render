// Drives the built dist/mcp-server.js over stdio against a fake Fused Render
// (node:http on a port the OS picks). `npm test` builds first.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as readline from "node:readline";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const serverScript = join(root, "dist", "mcp-server.js");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const readerAnswer = JSON.parse(readFileSync(join(here, "fixtures", "reader-answer.json"), "utf8"));
const LAYOUT_VIEW = "/opt/fused-render/templates/canvas/template.html";
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex").toString("base64");

// -- a fake Fused Render ---------------------------------------------------------

function idleState(name, extra = {}) {
  return {
    name,
    env: "prod",
    watching: true,
    legs: {
      embed_to_disk: { state: "idle", oldest_age_ms: null, reason: null },
      disk_to_embed: { state: "idle", oldest_age_ms: null, reason: null },
      disk_to_server: { state: "idle", oldest_age_ms: null, reason: null, last_push_at: null, push_seq: 0 },
      server_to_disk: { state: "idle", since_ms: null, changed: [], reason: null },
    },
    disk_rev: 0,
    watcher_epoch: "e1",
    owner: { pid: 1, port: 1 },
    other_watchers: [],
    error_detail: [],
    fix_active: false,
    base_revision: null,
    server_revision: null,
    lease: null,
    ...extra,
  };
}

async function startFake() {
  const fake = { requests: [], routes: {}, cloneDir: "", url: "" };
  fake.reset = () => {
    fake.requests = [];
    fake.routes = {
      "GET /api/health": () => [200, { pid: 1, version: "test" }],
      "GET /api/canvases/clone-of": (q) => [200, { canvas: q.get("path") === fake.cloneDir ? { env: "prod", name: "demo" } : null }],
      "GET /api/canvases/sync/state": (q) => [200, idleState(q.get("name"))],
      "GET /api/canvases/status": () => [200, { layout_view: LAYOUT_VIEW, envs: {} }],
      "POST /api/run": () => [200, readerAnswer],
      "POST /api/canvases/layout-shot": (_q, body) => [
        200,
        { image: PNG, mime: "image/png", width: 1568, height: 780, nodes: 2, folders: 1, edges: 1, focus: body.focus ?? null },
      ],
      "POST /api/canvases/sync/push": () => [200, { name: "demo", env: "prod", dir: fake.cloneDir, push_state: "idle", push_seq: 3, error: null, error_detail: [], ok: true }],
      "POST /api/canvases/sync/pull": () => [200, { name: "demo", env: "prod", dir: fake.cloneDir, push_state: "idle", push_seq: 3, error: null, error_detail: [], ok: true, trash: null }],
    };
  };
  fake.reset();
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const url = new URL(req.url, "http://fake");
      const body = raw ? JSON.parse(raw) : {};
      fake.requests.push({ method: req.method, path: url.pathname, query: url.searchParams, body, headers: req.headers });
      const route = fake.routes[`${req.method} ${url.pathname}`];
      const [status, json] = route ? route(url.searchParams, body) : [404, { error: "no such route" }];
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(json));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  fake.url = `http://127.0.0.1:${server.address().port}`;
  fake.close = () => new Promise((resolve) => server.close(resolve));
  return fake;
}

// -- an MCP client over the child's stdio ----------------------------------------

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.FUSED_RENDER_URL;
  delete env.FUSED_RENDER_ORIGIN;
  return env;
}

function startClient(args, env) {
  const child = spawn(process.execPath, [serverScript, ...args], { stdio: ["pipe", "pipe", "pipe"], env });
  const waiting = new Map();
  const stray = [];
  let next = 1;
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line); // anything but JSON on stdout fails here
    const resolve = waiting.get(message.id);
    if (resolve) {
      waiting.delete(message.id);
      resolve(message);
    } else stray.push(message);
  });
  child.stderr.resume();
  const exited = new Promise((resolve) => child.on("exit", resolve));
  return {
    stray,
    request(method, params) {
      const id = next++;
      return new Promise((resolve) => {
        waiting.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    },
    notify(method, params) {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    },
    raw(line) {
      child.stdin.write(line + "\n");
    },
    async call(name, args = {}) {
      const answer = await this.request("tools/call", { name, arguments: args });
      assert.ok(answer.result, `tools/call ${name} answered ${JSON.stringify(answer)}`);
      return answer.result;
    },
    async close() {
      child.stdin.end();
      return exited;
    },
  };
}

const textOf = (result) => result.content.filter((p) => p.type === "text").map((p) => p.text).join("\n");

function makeClone() {
  // Real path: the server compares the working folder as the OS reports it.
  const base = realpathSync(mkdtempSync(join(tmpdir(), "fused-canvas-test-")));
  const dir = join(base, "canvas", "prod", "user", "demo");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "canvas.toml"), 'type = "canvas"\nversion = 2\n');
  writeFileSync(join(dir, "load.py"), "");
  writeFileSync(join(dir, "chart.json"), "{}");
  writeFileSync(join(dir, "stray.py"), "");
  writeFileSync(join(dir, "_helpers.py"), "");
  writeFileSync(join(dir, "CLAUDE.md"), "");
  const home = join(base, "home");
  mkdirSync(home);
  return { base, dir, home };
}

// -- tests -----------------------------------------------------------------------

describe("mcp server against a fake Fused Render", () => {
  let fake;
  let clone;
  let client;

  before(async () => {
    fake = await startFake();
    clone = makeClone();
    fake.cloneDir = clone.dir;
    client = startClient(["--url", fake.url, "--dir", clone.dir], cleanEnv({ FUSED_RENDER_HOME: clone.home }));
  });
  after(async () => {
    await client.close();
    await fake.close();
    rmSync(clone.base, { recursive: true, force: true });
  });
  beforeEach(() => fake.reset());

  test("initialize echoes a supported protocol version and offers tools", async () => {
    const answer = await client.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    assert.equal(answer.result.protocolVersion, "2025-03-26");
    assert.deepEqual(answer.result.capabilities, { tools: {} });
    assert.equal(answer.result.serverInfo.name, "fused-canvas");
    const newer = await client.request("initialize", { protocolVersion: "2099-01-01" });
    assert.equal(newer.result.protocolVersion, "2025-06-18");
  });

  test("notifications get no answer; ping and unknown methods do", async () => {
    client.notify("notifications/initialized");
    const ping = await client.request("ping");
    assert.deepEqual(ping.result, {});
    const unknown = await client.request("resources/list");
    assert.equal(unknown.error.code, -32601);
    client.raw("{not json");
    const after = await client.request("ping");
    assert.deepEqual(after.result, {});
    assert.deepEqual(client.stray.map((m) => m.error?.code), [-32700]);
  });

  test("tools/list matches the manifest's language model tools", async () => {
    const { result } = await client.request("tools/list");
    const declared = manifest.contributes.languageModelTools;
    assert.deepEqual(result.tools.map((t) => t.name), declared.map((t) => t.name));
    for (const tool of declared) {
      const listed = result.tools.find((t) => t.name === tool.name);
      assert.equal(listed.description, tool.modelDescription, tool.name);
      assert.deepEqual(listed.inputSchema, tool.inputSchema, tool.name);
    }
  });

  test("an unknown tool is a protocol error", async () => {
    const answer = await client.request("tools/call", { name: "nope", arguments: {} });
    assert.equal(answer.error.code, -32602);
  });

  test("status: summary first, then legs, lease and revisions", async () => {
    fake.routes["GET /api/canvases/sync/state"] = (q) => [
      200,
      idleState(q.get("name"), {
        legs: {
          ...idleState("demo").legs,
          disk_to_server: {
            state: "pending",
            oldest_age_ms: 4200,
            reason: "waiting for the Claude session in this folder to finish",
            waiting_on_session: true,
            last_push_at: Date.now() / 1000 - 120,
            push_seq: 2,
          },
        },
        lease: { owner: "me@example.com", lease_until: "2026-12-14T15:00:00Z", mine: true },
        base_revision: 7,
        server_revision: 8,
        pending_files: 2,
      }),
    ];
    const result = await client.call("fused_canvas_status");
    assert.equal(result.isError, false);
    const lines = textOf(result).split("\n");
    assert.match(lines[0], /^Waiting to publish: waiting for the Claude session in this folder to finish\. Call fused_canvas_publish/);
    const body = lines.join("\n");
    assert.match(body, /- Publish \(this folder to the server\): pending for 4 s; .*last published 2 min ago; 2 publishes so far/);
    assert.match(body, /Files changed since the last sync point: 2/);
    assert.match(body, /Edit lease: held by this Fused Render \(me@example.com\) until 2026-12-14T15:00:00Z/);
    assert.match(body, /Revisions: this folder is based on 7; the server is at 8 \(the server is ahead\)/);
    const request = fake.requests.find((r) => r.path === "/api/canvases/sync/state");
    assert.equal(request.query.get("env"), "prod");
    assert.equal(request.query.get("name"), "demo");
    assert.equal(request.query.get("files"), "1");
  });

  test("status: a failed publish leads with the failure and carries its output", async () => {
    fake.routes["GET /api/canvases/sync/state"] = (q) => [
      200,
      idleState(q.get("name"), {
        legs: {
          ...idleState("demo").legs,
          disk_to_server: { state: "error", oldest_age_ms: 1000, reason: "validation failed: load", last_push_at: null, push_seq: 0 },
        },
        error_detail: ["load.py: line 3: invalid syntax", "1 node failed"],
      }),
    ];
    const text = textOf(await client.call("fused_canvas_status"));
    assert.match(text, /^Publishing failed: validation failed: load\./);
    assert.match(text, /Publish error output:\nload\.py: line 3: invalid syntax\n1 node failed$/);
  });

  test("status: a held publish over server changes says to pull", async () => {
    fake.routes["GET /api/canvases/sync/state"] = (q) => [
      200,
      idleState(q.get("name"), {
        legs: {
          ...idleState("demo").legs,
          disk_to_server: { state: "held", oldest_age_ms: 1000, reason: "server changed: chart (changed)", last_push_at: null, push_seq: 0 },
          server_to_disk: { state: "stale", since_ms: 500, changed: [{ slug: "chart", kind: "changed" }], reason: "server changed: chart (changed)" },
        },
      }),
    ];
    const text = textOf(await client.call("fused_canvas_status"));
    assert.match(text, /^Publishing is held: server changed: chart \(changed\)\. Pull the server's changes with fused_canvas_pull, then publish\./);
  });

  test("status: a canvas nobody syncs says so", async () => {
    fake.routes["GET /api/canvases/sync/state"] = (q) => [200, { ...idleState(q.get("name")), watching: false, owner: null }];
    const text = textOf(await client.call("fused_canvas_status"));
    assert.match(text, /^Not syncing: Fused Render has no watcher running for this canvas/);
  });

  test("structure: the reader's answer as nodes, folders, edges and files", async () => {
    const result = await client.call("fused_canvas_structure");
    assert.equal(result.isError, false);
    const text = textOf(result);
    assert.match(text, /^Canvas "Demo" \(demo, environment prod\): 2 nodes, 1 folder, 1 edge\./);
    assert.match(text, /- load: udf, file load\.py, in folder "Inputs", at x 40, y 75, size 700 x 500/);
    assert.match(text, /- chart: widget, file chart\.json, at x 900, y 75/);
    assert.match(text, /- Inputs: holds load, at x 0, y 0, size 780 x 615/);
    assert.match(text, /- load -> chart/);
    assert.match(text, /Node files in the folder: chart\.json, load\.py, stray\.py\n/);
    assert.match(text, /Files no canvas\.toml row names \(not on the canvas\): stray\.py/);
    const run = fake.requests.find((r) => r.path === "/api/run");
    assert.deepEqual(run.body, { py: "./reader.py", html: LAYOUT_VIEW, params: { file: join(clone.dir, "canvas.toml") } });
    assert.equal(run.headers["x-fused"], "1");
  });

  test("structure: a canvas.toml that does not parse", async () => {
    fake.routes["POST /api/run"] = () => [
      200,
      { ok: false, error: { type: "tomllib.TOMLDecodeError", message: "Expected ']' at the end of a table declaration (at line 2, column 8)" } },
    ];
    const result = await client.call("fused_canvas_structure");
    assert.equal(result.isError, true);
    assert.equal(textOf(result), "canvas.toml does not parse: Expected ']' at the end of a table declaration (at line 2, column 8)");
  });

  test("screenshot: an image part and a one-line summary", async () => {
    const result = await client.call("fused_canvas_screenshot", { focus: "Inputs" });
    assert.equal(result.isError, false);
    assert.deepEqual(result.content[1], { type: "image", data: PNG, mimeType: "image/png" });
    assert.equal(result.content[0].text, "Layout framed on Inputs, 1568 x 780 px: 2 nodes, 1 folder, 1 edge. Drawn from canvas.toml on disk; nothing was run.");
    const shot = fake.requests.find((r) => r.path === "/api/canvases/layout-shot");
    assert.deepEqual(shot.body, { path: clone.dir, focus: "Inputs" });
  });

  test("screenshot: no browser installed", async () => {
    fake.routes["POST /api/canvases/layout-shot"] = () => [
      422,
      { error: "no Chrome, Chromium, Edge or Brave browser is installed, so the layout cannot be drawn here", no_browser: true },
    ];
    const result = await client.call("fused_canvas_screenshot");
    assert.equal(result.isError, true);
    assert.match(textOf(result), /^The layout cannot be drawn here: no Chrome, Chromium, Edge or Brave browser is installed/);
    assert.match(textOf(result), /fused_canvas_structure still describes the layout/);
  });

  test("screenshot: an unknown focus keeps the server's list of names", async () => {
    fake.routes["POST /api/canvases/layout-shot"] = () => [422, { error: 'nothing on this canvas is named "x" — names: Inputs, load, chart' }];
    const result = await client.call("fused_canvas_screenshot", { focus: "x" });
    assert.equal(textOf(result), 'The layout could not be drawn: nothing on this canvas is named "x" — names: Inputs, load, chart.');
  });

  test("publish: a push that landed", async () => {
    const result = await client.call("fused_canvas_publish");
    assert.equal(result.isError, false);
    assert.equal(textOf(result), "Published: the canvas on the server now matches this folder (publish 3).");
    const push = fake.requests.find((r) => r.path === "/api/canvases/sync/push");
    assert.deepEqual(push.body, { env: "prod", name: "demo" });
    assert.equal(push.headers["x-fused"], "1");
  });

  test("publish: a failed push reports the CLI's output", async () => {
    fake.routes["POST /api/canvases/sync/push"] = () => [
      200,
      { name: "demo", push_state: "error", push_seq: 2, error: "fused canvas push failed: 1 node invalid", error_detail: ["chart.json: not JSON"], ok: false },
    ];
    const result = await client.call("fused_canvas_publish");
    assert.equal(result.isError, true);
    assert.equal(textOf(result), "Publishing failed: fused canvas push failed: 1 node invalid.\n\nError output:\nchart.json: not JSON\n\nFix the files and publish again.");
  });

  test("publish: refused because the server changed", async () => {
    fake.routes["POST /api/canvases/sync/push"] = () => [
      409,
      {
        error: "the canvas changed on the server since the last sync (chart (changed)); pull first",
        code: "server_changed",
        server_stale: { udfs: [{ slug: "chart", kind: "changed" }] },
        pull_error: null,
      },
    ];
    const result = await client.call("fused_canvas_publish");
    assert.equal(result.isError, true);
    assert.match(textOf(result), /^Not published: the canvas changed on the server since the last sync \(chart \(changed\)\)\. Pull those changes with fused_canvas_pull, then publish again\./);
  });

  test("publish: busy and no watcher are refusals, not failures of the canvas", async () => {
    fake.routes["POST /api/canvases/sync/push"] = () => [409, { error: "a sync operation is in flight for this canvas; try again in a moment", code: "busy" }];
    assert.equal(textOf(await client.call("fused_canvas_publish")), "Not published: a sync operation is in flight for this canvas; try again in a moment. Nothing failed; this is a timing clash.");
    fake.routes["POST /api/canvases/sync/push"] = () => [409, { error: "canvas 'prod/demo' is not being synced (no watcher is running)", code: "no_watcher" }];
    assert.match(textOf(await client.call("fused_canvas_publish")), /^Not published: Fused Render is not syncing canvas demo/);
  });

  test("publish: a push that did not land without an error reads the held reason", async () => {
    fake.routes["POST /api/canvases/sync/push"] = () => [200, { name: "demo", push_state: "held", push_seq: 2, error: null, error_detail: [], ok: false }];
    fake.routes["GET /api/canvases/sync/state"] = (q) => [
      200,
      idleState(q.get("name"), {
        legs: {
          ...idleState("demo").legs,
          disk_to_server: { state: "held", oldest_age_ms: 10, reason: "checked out by ann@example.com", last_push_at: null, push_seq: 2 },
          server_to_disk: { state: "leased", since_ms: null, changed: [], reason: "checked out by ann@example.com", owner: "ann@example.com" },
        },
      }),
    ];
    const result = await client.call("fused_canvas_publish");
    assert.equal(result.isError, true);
    assert.equal(textOf(result), "Not published. Publishing is held: checked out by ann@example.com. It resumes when the edit lease is released.");
  });

  test("pull: merged, with the backup folder named", async () => {
    fake.routes["POST /api/canvases/sync/pull"] = () => [200, { name: "demo", push_state: "pending", ok: true, trash: "/x/.sync/trash/demo/1" }];
    const result = await client.call("fused_canvas_pull");
    assert.equal(result.isError, false);
    assert.equal(
      textOf(result),
      "Pulled: the server's version of the canvas is merged into this folder.\nA copy of the folder from before the pull is in /x/.sync/trash/demo/1.\nLocal edits remain to be published; the merged folder publishes next.",
    );
  });

  test("pull: a pull that did not land", async () => {
    fake.routes["POST /api/canvases/sync/pull"] = () => [200, { name: "demo", push_state: "held", ok: false, trash: null, pull_error: "download failed: 502" }];
    const result = await client.call("fused_canvas_pull");
    assert.equal(result.isError, true);
    assert.equal(textOf(result), "Pulling failed: download failed: 502.");
  });

  test("a folder that is not a clone", async () => {
    fake.routes["GET /api/canvases/clone-of"] = () => [200, { canvas: null }];
    const result = await client.call("fused_canvas_status");
    assert.equal(result.isError, true);
    assert.match(textOf(result), /^This folder is not a clone of a Fused canvas: /);
    assert.ok(!fake.requests.some((r) => r.path === "/api/canvases/sync/state"));
  });
});

describe("finding Fused Render", () => {
  let fake;
  let clone;

  before(async () => {
    fake = await startFake();
    clone = makeClone();
    fake.cloneDir = clone.dir;
  });
  after(async () => {
    await fake.close();
    rmSync(clone.base, { recursive: true, force: true });
  });

  test("an unreachable server is a tool error, not a protocol error", async () => {
    const gone = createServer();
    await new Promise((resolve) => gone.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${gone.address().port}`;
    await new Promise((resolve) => gone.close(resolve));
    const client = startClient(["--url", url, "--dir", clone.dir], cleanEnv({ FUSED_RENDER_HOME: clone.home }));
    try {
      const result = await client.call("fused_canvas_status");
      assert.equal(result.isError, true);
      assert.equal(
        textOf(result),
        `Fused Render is not reachable at ${url}. Start it (run fused-render, or open the canvas folder in VS Code with the Fused Canvas extension) and try again.`,
      );
    } finally {
      await client.close();
    }
  });

  test("the address Fused Render publishes in server.json", async () => {
    writeFileSync(join(clone.home, "server.json"), JSON.stringify({ origin: fake.url, pid: 1 }));
    const client = startClient(["--dir", clone.dir], cleanEnv({ FUSED_RENDER_HOME: clone.home }));
    try {
      const result = await client.call("fused_canvas_status");
      assert.equal(result.isError, false, textOf(result));
    } finally {
      await client.close();
      rmSync(join(clone.home, "server.json"));
    }
  });

  test("the port on the canvas's sync lock comes first", async () => {
    const syncDir = join(clone.base, "canvas", "prod", ".sync");
    mkdirSync(syncDir, { recursive: true });
    writeFileSync(join(syncDir, "demo.lock"), JSON.stringify({ pid: 1, port: Number(new URL(fake.url).port), since: 0 }));
    // server.json names another live server that knows no such clone: had it
    // been asked first, the answer would be "not a clone".
    const other = await startFake();
    other.cloneDir = "/nowhere";
    writeFileSync(join(clone.home, "server.json"), JSON.stringify({ origin: other.url, pid: 1 }));
    try {
      // No --dir: the clone is the working directory.
      const result = await clientIn(clone.dir, cleanEnv({ FUSED_RENDER_HOME: clone.home }));
      assert.equal(result.isError, false, textOf(result));
      assert.equal(other.requests.length, 0);
    } finally {
      await other.close();
      rmSync(syncDir, { recursive: true, force: true });
      rmSync(join(clone.home, "server.json"));
    }
  });

  test("FUSED_RENDER_URL names the server", async () => {
    const client = startClient(["--dir", clone.dir], { ...cleanEnv({ FUSED_RENDER_HOME: clone.home }), FUSED_RENDER_URL: fake.url });
    try {
      const result = await client.call("fused_canvas_status");
      assert.equal(result.isError, false, textOf(result));
    } finally {
      await client.close();
    }
  });
});

/** One status call from a server started with `cwd` as its working folder. */
async function clientIn(cwd, env) {
  const child = spawn(process.execPath, [serverScript], { stdio: ["pipe", "pipe", "ignore"], env, cwd });
  const line = new Promise((resolve) => readline.createInterface({ input: child.stdout }).once("line", resolve));
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "fused_canvas_status", arguments: {} } }) + "\n");
  const answer = JSON.parse(await line);
  child.stdin.end();
  return answer.result;
}
