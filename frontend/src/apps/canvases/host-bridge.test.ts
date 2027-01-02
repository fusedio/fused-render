import { describe, expect, test } from "bun:test";
import { HOST_SELECT_MESSAGE, hostBridgeOrigin, hostSelectAsk } from "./host-bridge";

describe("hostBridgeOrigin", () => {
  const webview = "vscode-webview://0a1b2c3d";

  test("an embed framed by an editor webview speaks to that exact origin", () => {
    expect(hostBridgeOrigin({ embed: true, framed: true, ancestorOrigins: [webview] })).toBe(webview);
  });

  test("not embedded, not framed, or no known parent: no bridge", () => {
    expect(hostBridgeOrigin({ embed: false, framed: true, ancestorOrigins: [webview] })).toBeNull();
    expect(hostBridgeOrigin({ embed: true, framed: false, ancestorOrigins: [webview] })).toBeNull();
    expect(hostBridgeOrigin({ embed: true, framed: true, ancestorOrigins: undefined })).toBeNull();
    expect(hostBridgeOrigin({ embed: true, framed: true, ancestorOrigins: [] })).toBeNull();
  });

  test("any other parent origin is refused", () => {
    for (const origin of ["https://example.com", "http://127.0.0.1:1885", "null", "vscode-webview://", "file://"]) {
      expect(hostBridgeOrigin({ embed: true, framed: true, ancestorOrigins: [origin] })).toBeNull();
    }
  });
});

describe("hostSelectAsk", () => {
  test("a select names a node, or null to deselect", () => {
    expect(hostSelectAsk({ type: HOST_SELECT_MESSAGE, udfName: "roads" })).toEqual({ udfName: "roads" });
    expect(hostSelectAsk({ type: HOST_SELECT_MESSAGE, udfName: null })).toEqual({ udfName: null });
  });

  test("anything else is not an ask", () => {
    expect(hostSelectAsk(null)).toBeNull();
    expect(hostSelectAsk("fused-host-select")).toBeNull();
    expect(hostSelectAsk({ type: "fused-embed-select", udfName: "roads" })).toBeNull();
    expect(hostSelectAsk({ type: HOST_SELECT_MESSAGE })).toBeNull();
    expect(hostSelectAsk({ type: HOST_SELECT_MESSAGE, udfName: "  " })).toBeNull();
    expect(hostSelectAsk({ type: HOST_SELECT_MESSAGE, udfName: 3 })).toBeNull();
  });
});
