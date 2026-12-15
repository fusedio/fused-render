// A sign-in started in another document (the Canvases page, the Share
// dialog, another window) reaches this document's sign-in line on the
// sign-in channel: the line adopts it, and shows the account once it lands,
// with no reload.
import { afterEach, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { createElement } from "react";
import { useWorkbenchSignIn } from "@shell/settings/accounts";
import { announceWorkbenchAuth, onWorkbenchAuth } from "@platform/lib/workbench-auth";

type Line = ReturnType<typeof useWorkbenchSignIn>;

// The server's side of the store: what /api/canvases/status answers.
const server = { loggedIn: false, inFlight: false, stamp: null as number | null };
// Holds the cancel POST's answer, so a test can look at the line while it is out.
let cancelGate: Promise<void> = Promise.resolve();
const realFetch = globalThis.fetch;

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

function stubFetch() {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("/api/canvases/status")) {
      return json({
        enabled: true,
        logged_in: server.loggedIn,
        creds_stamp: server.stamp,
        login_in_flight: server.inFlight,
        login_url: server.inFlight ? "https://example.test/device" : null,
        login_env: server.inFlight ? "prod" : null,
        login_error: null,
        envs: {},
      });
    }
    if (url.includes("/api/canvases/whoami")) {
      return json({ handle: "tester", email: "tester@example.com" });
    }
    if (url.includes("/api/canvases/login/cancel")) {
      await cancelGate;
      server.inFlight = false;
      return json({ ok: true });
    }
    // Nothing else is this test's: refuse it.
    return new Response("not stubbed", { status: 599 });
  }) as typeof fetch;
}

let line: Line | null = null;
function Probe() {
  line = useWorkbenchSignIn("prod", false);
  return null;
}

async function until(what: string, ok: () => boolean, ms = 8_000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });
  }
}

let box: ReactTestRenderer | null = null;
afterEach(async () => {
  if (box) await act(async () => box!.unmount());
  box = null;
  line = null;
  globalThis.fetch = realFetch;
});

test("a sign-in started and finished in another document updates the line without a reload", async () => {
  Object.assign(server, { loggedIn: false, inFlight: false, stamp: null });
  stubFetch();
  await act(async () => {
    box = create(createElement(Probe));
  });
  await until("the first read", () => line?.status?.logged_in === false);
  expect(line!.loggingIn).toBe(false);

  // Another document starts the sign-in and says so on the channel.
  server.inFlight = true;
  const other = new BroadcastChannel("fused-render:workbench-auth");
  other.postMessage({ from: "another-document" });
  other.close();
  await until("the line adopts the sign-in", () => line?.loggingIn === true);
  expect(line!.loginUrl).toBe("https://example.test/device");

  // The browser round trip completes: the credentials file appears.
  Object.assign(server, { loggedIn: true, inFlight: false, stamp: 1 });
  await until("the line shows the account", () => line?.signedIn === true && line?.loggingIn === false);
  expect(line!.handle).toBe("tester@example.com");
}, 20_000);

test("Cancel does not pick the sign-in back up while the cancel is out", async () => {
  Object.assign(server, { loggedIn: false, inFlight: true, stamp: null });
  stubFetch();
  await act(async () => {
    box = create(createElement(Probe));
  });
  await until("the line adopts the sign-in", () => line?.loggingIn === true);

  let release!: () => void;
  cancelGate = new Promise<void>((r) => (release = r));
  let cancelled!: Promise<unknown>;
  await act(async () => {
    cancelled = line!.onCancel();
    await new Promise((r) => setTimeout(r, 50));
  });
  // The server still names this store while the POST is out: the line stays idle.
  await act(async () => {
    await new Promise((r) => setTimeout(r, 300));
  });
  expect(line!.loggingIn).toBe(false);

  await act(async () => {
    release();
    await cancelled;
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 300));
  });
  expect(line!.loggingIn).toBe(false);
  expect(line!.error).toBeNull();
  cancelGate = Promise.resolve();
}, 20_000);

test("an announce in this document runs this document's subscribers once, and does not loop", () => {
  let heard = 0;
  const off = onWorkbenchAuth(() => {
    heard += 1;
  });
  announceWorkbenchAuth();
  expect(heard).toBe(1);
  off();
  announceWorkbenchAuth();
  expect(heard).toBe(1);
});

test("a sign-in announced in this document updates a line here", async () => {
  Object.assign(server, { loggedIn: false, inFlight: false, stamp: null });
  stubFetch();
  await act(async () => {
    box = create(createElement(Probe));
  });
  await until("the first read", () => line?.status?.logged_in === false);
  Object.assign(server, { loggedIn: true, inFlight: false, stamp: 1 });
  await act(async () => announceWorkbenchAuth());
  await until("the line shows the account", () => line?.signedIn === true);
}, 20_000);
