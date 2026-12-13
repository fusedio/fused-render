import { afterEach, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { Prefs } from "@platform/lib/api";
import { Switch } from "@platform/shadcn/ui/switch";
import { BetaUpdatesControl } from "./general";

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

for (const initial of [false, true, undefined]) {
  test(`beta updates with stored value ${initial}`, async () => {
    const prefs = { update: { beta: initial, auto_download: true } } as Prefs;
    const writes: unknown[] = [];
    const received: Prefs[] = [];
    globalThis.fetch = (async (url, init) => {
      writes.push([url, init?.method, JSON.parse(String(init?.body))]);
      return Response.json({ update: { beta: !initial, auto_download: true } });
    }) as typeof fetch;
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<BetaUpdatesControl prefs={prefs} onChange={(p) => received.push(p)} />);
    });
    const toggle = view.root.findByType(Switch);
    expect(toggle.props.checked).toBe(initial === true);
    expect(toggle.props.disabled).toBe(initial === undefined);
    if (initial !== undefined) {
      await act(async () => toggle.props.onCheckedChange(!initial));
      expect(writes).toEqual([["/api/prefs", "PUT", { beta_updates: !initial }]]);
      expect(received[0]?.update).toEqual({ beta: !initial, auto_download: true });
    }
    await act(async () => view.unmount());
  });
}
