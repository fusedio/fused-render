// The ⌥Space launcher (launcher.html → here), hosted in a WKWebView panel by fused_render/launcher_panel.py; a
// plain browser tab works too (dev backdrop, opens navigate). The panel itself — the field, the rows, the search
// over GET /api/launcher, the keys — is the launcher's VIEW (./launcher-view), the one the app window's in-app
// search draws too (SPEC §57). What is this page's own: the bridge to the native panel (`size`, `open`, `home`,
// `close`; `launcherShown`, `launcherSettings`), the foot's click-to-record shortcut button (PUT /api/prefs +
// POST /api/launcher/suspend), and the size report.
//
// What the rows ARE is the server's call: apps (app/appfile) and, by typing — with Canvases on
// (launcher.py `_canvases_offered`; this page never reads the flag) — every canvas of the account, cloned or not
// (`kind: "canvas"`, opening the canvas's editor, wearing its initials tile), then bots and experts (`kind: "bot"`),
// tasks (`kind: "task"`, keyed by the task's key: the native side opens the Tasks page on its chat), files and
// folders, then the bottom rows (the shell home and the Bots page, `home: true`,
// kinds "home" and "bots"). The bottom rows sit under the list while the query is empty; a typed query ranks them
// with everything else (launcher.py `results`), so the page keeps the server's `apps` order as it came.
import "../styles/launcher-view.css";
import "../platform/ui/bot-dot.css";
import botHomeImg from "@assets/fusedbot-icon-1024.png";
import renderHomeImg from "@assets/fusedrender-icon-1024.png";
import type { LauncherRow } from "./launcher-lib";
import { mountLauncherView } from "./launcher-view";

interface LauncherSettings {
  hotkey?: string;
  display?: string;
  bound?: boolean;
}

declare global {
  interface Window {
    launcherShown?: () => void;
    launcherSettings?: (settings: LauncherSettings | null) => void;
  }
}
type Bridge = { postMessage(m: Record<string, unknown>): void };
const bridge = (): Bridge | undefined =>
  (window as unknown as { webkit?: { messageHandlers?: { launcher?: Bridge } } }).webkit?.messageHandlers?.launcher;

// The launcher panel (launcher_panel.py) tags its web view's UA; a plain
// browser tab (dev) gets a backdrop drawn here and navigates instead of
// asking the app to open a window.
const INAPP = navigator.userAgent.includes("FusedRender/");
document.body.classList.add(INAPP ? "inapp" : "dev");

const HDRS = { "X-Fused": "1", "Content-Type": "application/json" };
const state = { recording: false, settings: null as LauncherSettings | null, lastH: 0 };

// ---------- actions ----------
function openHome() {
  const b = bridge();
  if (b) b.postMessage({ type: "home" });
  else location.href = "/";
}
// The Bots page row: the native side opens the page itself on `kind: "bots"`, no key.
function openBots() {
  const b = bridge();
  if (b) b.postMessage({ type: "open", kind: "bots", key: "" });
  else location.href = "/bots";
}
function open(app: LauncherRow) {
  if (app.home) { if (app.kind === "bots") openBots(); else openHome(); return; }
  // The native side opens by (kind, key): a bot's key is its id (the row's `path`), an s3 row's its `s3://`
  // address, anything else its real path.
  const b = bridge();
  if (b) b.postMessage({ type: "open", kind: app.kind, key: app.path });
  else location.href = app.url || "/";
}
function close() {
  view.cancelQueued();
  bridge()?.postMessage({ type: "close" });
}

// ---------- the view ----------
const shortcut = document.createElement("button");
shortcut.type = "button";
shortcut.title = "Click, then press the new shortcut";
shortcut.textContent = "⌥Space";
const view = mountLauncherView(document.getElementById("root") as HTMLElement, {
  onPick: open,
  onClose: close,
  onRender: () => report(),
  images: { home: renderHomeImg, bots: botHomeImg },
  shortcut,
  keyTarget: document,
  mac: true,
});
const panel = view.panel;
function report() {
  const h = Math.ceil(panel.getBoundingClientRect().height);
  if (h === state.lastH) return;
  state.lastH = h;
  bridge()?.postMessage({ type: "size", width: panel.offsetWidth, height: h });
}

// ---------- net ----------
async function put(body: Record<string, unknown>): Promise<LauncherSettings> {
  const r = await fetch("/api/prefs", { method: "PUT", headers: HDRS, body: JSON.stringify(body || {}) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || ("PUT /api/prefs " + r.status));
  return data.launcher || {};
}
// While the footer recorder is armed the app unbinds its live shortcuts
// (the Carbon hotkey and the row digits), else pressing the current
// combination toggles this panel closed instead of being recorded.
function suspend(on: boolean) {
  fetch("/api/launcher/suspend", { method: "POST", headers: HDRS, body: JSON.stringify({ on }) })
    .catch(() => undefined);
}
async function loadSettings() {
  try {
    const r = await fetch("/api/prefs", { cache: "no-store" });
    if (r.ok) setSettings((await r.json()).launcher || {});
  } catch { /* footer keeps its last label */ }
}
function setSettings(h: LauncherSettings) {
  state.settings = h;
  if (state.recording) return;
  shortcut.textContent = h.display || h.hotkey || "—";
  shortcut.classList.toggle("bad", h.bound === false);
  shortcut.title = h.bound === false
    ? "Could not bind this shortcut (another app may use it). Click, then press a new one."
    : "Click, then press the new shortcut";
}

function reset() {
  // The panel was closed (click-away) mid-recording: give the shortcuts back.
  if (state.recording) suspend(false);
  state.recording = false;
  shortcut.classList.remove("rec");
  if (state.settings) setSettings(state.settings);
  view.shown();
}

// ---------- the shortcut recorder ----------
const MODS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "Fn"]);
function recordKey(e: KeyboardEvent) {
  e.preventDefault();
  if (e.key === "Escape") { state.recording = false; suspend(false); shortcut.classList.remove("rec"); setSettings(state.settings || {}); view.focus(); return; }
  if (MODS.has(e.key)) return; // wait for the key itself
  const mods: string[] = [];
  if (e.ctrlKey) mods.push("ctrl");
  if (e.altKey) mods.push("alt");
  if (e.shiftKey) mods.push("shift");
  if (e.metaKey) mods.push("cmd");
  if (!mods.length) { shortcut.textContent = "Add a modifier (⌥ ⌘ ⌃ ⇧)…"; return; }
  const spec = mods.concat([e.code]).join("+");
  state.recording = false;
  shortcut.classList.remove("rec");
  put({ launcher_hotkey: spec })
    .then((h) => { setSettings(h); setTimeout(loadSettings, 300); })
    .catch((err) => { shortcut.textContent = String(err?.message || err); shortcut.classList.add("bad"); setTimeout(loadSettings, 1500); })
    // Resume AFTER the PUT: the rebind it triggers and this resume both
    // bind the stored spec, in that order, on the app's main thread.
    .finally(() => { suspend(false); view.focus(); });
}
// Capture, ahead of the view's keys: while recording, every press is the recorder's.
document.addEventListener("keydown", (e) => {
  if (!state.recording) return;
  e.stopImmediatePropagation();
  recordKey(e);
}, true);

shortcut.addEventListener("click", () => {
  state.recording = true;
  suspend(true);
  shortcut.classList.add("rec");
  shortcut.classList.remove("bad");
  shortcut.textContent = "Press the new shortcut…";
  shortcut.focus();
});

// ---------- native hooks ----------
window.launcherShown = () => { reset(); loadSettings(); };
// The panel losing key (click-away) settles a typed-ahead ↩; the host sends no hide event.
window.addEventListener("blur", () => view.cancelQueued());
window.launcherSettings = (h) => setSettings(h || {});

new ResizeObserver(report).observe(panel);
// Boot: the first prefs read lands before the first rows, so the row hints use the bound modifier from the start
// (loadSettings swallows its own failures, so the rows come either way).
void loadSettings().then(reset);
