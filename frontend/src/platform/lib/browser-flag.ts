// IS THE EXPERIMENTAL "BROWSER" SWITCH ON (D1801, D1803)? The one question
// every surface of the family asks — tabs, profiles, site files, pills, calls —
// before it draws, binds or fetches anything: off means ABSENT (D1803), as if
// none of it were built. Read once per document from /api/config, before the
// first render (main.tsx), like the workspace host's own decision; a change of
// the switch reloads the window. Unseeded (the phone app's shell): off.
let on = false;

export function seedBrowserOn(config: { browser_tabs_enabled?: boolean } | null | undefined): void {
  on = config?.browser_tabs_enabled === true;
}

export function browserFeatureOn(): boolean {
  return on;
}

// THE OTHER WINDOWS follow the switch (D1803): the one it was flipped in
// reloads itself (settings/toggles.tsx) and says so here; every other window's
// top document that booted on the other answer reloads too, so none is left
// with web tabs the app has closed.
const CHANNEL = "fused:browser-switch";

function open(): BroadcastChannel | null {
  try {
    return typeof BroadcastChannel === "function" ? new BroadcastChannel(CHANNEL) : null;
  } catch {
    return null;
  }
}

export function announceBrowserSwitch(next: boolean): void {
  const c = open();
  c?.postMessage({ on: next });
  c?.close();
}

export function followBrowserSwitch(reload: () => void): void {
  const c = open();
  if (c) c.onmessage = (e) => { if (e.data?.on === !on) reload(); };
}
