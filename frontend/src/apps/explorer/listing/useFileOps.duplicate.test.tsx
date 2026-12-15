// Duplicate's pending selection. A row's copy is a row of this listing, so it
// is selected once the refetch paints it. The kebab's Duplicate of the folder
// ON SCREEN (`announce`) copies into the PARENT — never a row here — so it
// must not leave a pending selection behind: the reconcile would wait on it
// forever, or its fallback would force-select some other row.
import { expect, test } from "bun:test";
import { useRef, type MutableRefObject } from "react";
import { act, create } from "react-test-renderer";

import { installDomShim } from "@platform/lib/testDomShim";

installDomShim();

const { useFileOps } = await import("@apps/explorer/listing/useFileOps");
const { _resetNotificationsForTest } = await import("@platform/lib/notifications");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function installFetchStub(): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.startsWith("/api/config")) {
      return jsonResponse({
        start_dir: "/",
        home: "/home",
        fused_dir: "/home/Fused",
        version: "0",
        installed_version: null,
        cache_dir: "/home/.fused-render/cache",
        native_dir_picker: false,
      });
    }
    if (method === "GET" && url.startsWith("/api/fs/list")) {
      return jsonResponse({ path: "/home", entries: [] });
    }
    if (method === "POST" && url.startsWith("/api/fs/copy")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { dst: string };
      const name = body.dst.split("/").pop() ?? "";
      return jsonResponse({ path: body.dst, name, is_dir: true, size: 0, mtime: 0 });
    }
    throw new Error(`unexpected fetch in test: ${method} ${url}`);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

type Handle = { ops: ReturnType<typeof useFileOps>; pending: MutableRefObject<string | null> };

function Harness({ handleRef }: { handleRef: MutableRefObject<Handle | null> }) {
  const pendingSelectRef = useRef<string | null>(null);
  const ops = useFileOps({
    base: "/home/proj",
    clipboard: null,
    refetch: () => {},
    pendingSelectRef,
    ownsBar: false,
  });
  handleRef.current = { ops, pending: pendingSelectRef };
  return null;
}

async function duplicate(announce: boolean): Promise<string | null> {
  _resetNotificationsForTest();
  const restore = installFetchStub();
  try {
    const handleRef: MutableRefObject<Handle | null> = { current: null };
    await act(async () => {
      create(<Harness handleRef={handleRef} />);
    });
    await act(async () => {
      handleRef.current!.ops.doDuplicate(
        [{ path: "/home/proj", name: "proj", isDir: true, parentDir: "/home" }],
        announce ? { announce: true } : undefined,
      );
      await sleep(50);
    });
    return handleRef.current!.pending.current;
  } finally {
    restore();
    _resetNotificationsForTest();
  }
}

test("duplicating the folder on screen leaves no pending selection (its copy is not a row here)", async () => {
  expect(await duplicate(true)).toBeNull();
});

test("duplicating a row selects its copy", async () => {
  expect(await duplicate(false)).toBe("/home/proj copy");
});
