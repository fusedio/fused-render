// The floating recording pill (recording-pill.html → here). The native panel (fused_render/recording_pill_panel.py)
// hosts this page in a non-activating web view and pushes window.pillSet(list) (every active recording, newest
// last) / window.pillHidden(); the page polls GET /api/capture/{id}/state for each one's clock, paused flag and
// level, and talks back over window.webkit.messageHandlers.recpill ({type: ready|stop|open|gone|drag|size}).
// Nothing here needs a newer WebKit than macOS 13 ships.
import renderHomeImg from "@assets/fusedrender-icon-1024.png";
import { bars, combineStates, formatElapsed, groupByApp, iconFor, shapeLevel, smoothLevel, visibleApps, type PillGroup, type PillInfo, type PillState } from "./lib";

declare global {
  interface Window {
    pillSet?: (list: PillInfo[]) => void;
    pillShow?: (info: PillInfo) => void;
    pillHidden?: () => void;
  }
}
type Bridge = { postMessage(m: Record<string, unknown>): void };
const bridge = (): Bridge | undefined =>
  (window as unknown as { webkit?: { messageHandlers?: { recpill?: Bridge } } }).webkit?.messageHandlers?.recpill;
const post = (m: Record<string, unknown>) => { try { bridge()?.postMessage(m); } catch { /* panel gone */ } };

const INAPP = navigator.userAgent.includes("FusedRender/");
if (!INAPP) document.body.classList.add("dev");

const pill = document.getElementById("pill") as HTMLElement;
const appsEl = document.getElementById("apps") as HTMLElement;
const meterEl = document.getElementById("meter") as HTMLElement;
const meter = Array.from(meterEl.querySelectorAll<HTMLElement>("i"));
const stopBtn = document.getElementById("stop") as HTMLButtonElement;

const POLL_MS = 100;
let infos: PillInfo[] = [];
const states = new Map<string, PillState>();
let timer: number | undefined;
let polling = false;
let displayed = 0;
const BAR_MAX_PX = 24;

const artKey = (i: PillInfo) => JSON.stringify(i.icon ?? null);

// A group's element is keyed by group.key (data-id); its member ids / newest id / app live in data-* so a
// membership change updates the existing element (hover and the badge survive) instead of recreating it.
function syncEl(el: HTMLElement, g: PillGroup) {
  el.title = g.info.name;
  el.dataset.ids = JSON.stringify(g.ids);
  el.dataset.newest = g.info.id;
  el.dataset.app = g.info.app;
  const badge = el.querySelector<HTMLElement>(".badge");
  if (badge) badge.title = "Stop " + g.info.name;
}
const elIds = (el: HTMLElement): string[] => JSON.parse(el.dataset.ids ?? "[]");

function appEl(g: PillGroup): HTMLElement {
  const i = g.info;
  const art = iconFor(i);
  const el = document.createElement("div");
  el.className = "app" + (art.kind === "home" ? " home" : "");
  el.dataset.id = g.key;
  el.dataset.key = artKey(i);
  el.style.setProperty("--home-scale", art.scale);
  const wrap = document.createElement("div");
  wrap.className = "art";
  const img = document.createElement("img");
  img.alt = "";
  img.draggable = false;
  img.src = art.src ?? renderHomeImg;
  // An app icon that fails to load falls back to the home card rather than a broken glyph.
  if (art.kind === "app") img.onerror = () => {
    const fb = appEl({ ...g, info: { ...i, icon: null } });
    fb.dataset.key = artKey(i); // keep the key so a reconcile does not retry the broken icon
    // Carry over what was synced onto el while the icon loaded; the closure's g is stale.
    fb.dataset.ids = el.dataset.ids;
    fb.dataset.newest = el.dataset.newest;
    fb.dataset.app = el.dataset.app;
    fb.title = el.title;
    const fbBadge = fb.querySelector<HTMLElement>(".badge"), elBadge = el.querySelector<HTMLElement>(".badge");
    if (fbBadge && elBadge) fbBadge.title = elBadge.title;
    el.replaceWith(fb);
    applyPaused();
  };
  wrap.appendChild(img);
  const badge = document.createElement("span");
  badge.className = "badge";
  badge.appendChild(document.createElement("i"));
  // Stops every capture in the group, one message per id (the panel handles one id per message).
  badge.addEventListener("click", (e) => { e.stopPropagation(); for (const id of elIds(el)) post({ type: "stop", id }); });
  el.append(wrap, badge);
  el.addEventListener("click", () => post({ type: "open", id: el.dataset.newest ?? i.id, app: el.dataset.app ?? i.app }));
  syncEl(el, g);
  return el;
}

// A group reads paused only when every capture in it is (combineStates: a capture not polled yet counts as live).
function applyPaused() {
  appsEl.querySelectorAll<HTMLElement>(".app").forEach((el) => {
    el.classList.toggle("paused", combineStates(elIds(el), states).paused);
  });
}

function reportSize() {
  if (!pill.hidden) post({ type: "size", height: pill.offsetHeight });
}

function render() {
  const { shown, hidden, extra } = visibleApps(groupByApp(infos));
  // Reconcile by data-id so a pillSet/gone does not recreate the element under the cursor (:hover, stop badge).
  const existing = new Map<string, HTMLElement>();
  appsEl.querySelectorAll<HTMLElement>(".app").forEach((el) => existing.set(el.dataset.id ?? "", el));
  const wanted: HTMLElement[] = shown.map((g) => {
    const old = existing.get(g.key);
    if (old && old.dataset.key === artKey(g.info)) { syncEl(old, g); return old; }
    return appEl(g);
  });
  appsEl.querySelectorAll(".chip").forEach((c) => c.remove());
  if (extra > 0) {
    const chip = document.createElement("div");
    chip.className = "chip";
    chip.textContent = "+" + extra;
    chip.title = hidden.map((g) => g.info.name).join(", ");
    wanted.push(chip);
  }
  const wantedSet = new Set(wanted);
  Array.from(appsEl.children).forEach((c) => { if (!wantedSet.has(c as HTMLElement)) c.remove(); });
  wanted.forEach((el, k) => { if (appsEl.children[k] !== el) appsEl.insertBefore(el, appsEl.children[k] ?? null); });
  pill.classList.toggle("multi", infos.length > 1);
  stopBtn.title = infos.length > 1 ? "Stop all" : "Stop and save";
  applyPaused();
  reportSize();
}

function drawMeter() {
  const c = combineStates(infos.map((i) => i.id), states);
  displayed = smoothLevel(shapeLevel(c.level), displayed);
  pill.classList.toggle("paused", c.paused);
  meterEl.title = "Recording " + formatElapsed(c.seconds);
  meterEl.classList.toggle("live", !c.paused && displayed > 0.12);
  bars(displayed, c.paused).forEach((w, k) => { if (meter[k]) meter[k].style.width = Math.round(w * BAR_MAX_PX) + "px"; });
}

async function poll() {
  if (!infos.length || polling) return;
  polling = true;
  const ids = infos.map((i) => i.id);
  try {
    const gone: string[] = [];
    const fresh = new Map<string, PillState>();
    await Promise.all(ids.map(async (id) => {
      try {
        const r = await fetch("/api/capture/" + encodeURIComponent(id) + "/state", { cache: "no-store" });
        if (r.status === 404) gone.push(id);
        else if (r.ok) fresh.set(id, (await r.json()) as PillState);
      } catch { /* the server is restarting: keep the last frame */ }
    }));
    if (!infos.length) return;
    // pillSet / hideSelf may have dropped ids during the await: ignore their results.
    const current = new Set(infos.map((i) => i.id));
    for (const [id, st] of fresh) if (current.has(id)) states.set(id, st);
    for (let k = gone.length - 1; k >= 0; k--) if (!current.has(gone[k])) gone.splice(k, 1);
    if (gone.length) {
      for (const id of gone) { post({ type: "gone", id }); states.delete(id); }
      infos = infos.filter((i) => !gone.includes(i.id));
      if (!infos.length) { hideSelf(); return; }
      render();
    }
    applyPaused();
    drawMeter();
  } finally { polling = false; }
}

// Back to rest: no eased level carried over into the next recording's first frames.
function resetMeter() {
  displayed = 0;
  meterEl.classList.remove("live");
  meter.forEach((b) => { b.style.width = ""; });
}

function startPolling() {
  if (timer === undefined) timer = window.setInterval(poll, POLL_MS);
  void poll();
}
function hideSelf() {
  if (timer !== undefined) { window.clearInterval(timer); timer = undefined; }
  infos = [];
  states.clear();
  resetMeter();
  pill.hidden = true;
}

window.pillSet = (list: PillInfo[]) => {
  if (!list.length) { hideSelf(); return; }
  const keep = new Set(list.map((i) => i.id));
  for (const id of Array.from(states.keys())) if (!keep.has(id)) states.delete(id);
  // A list sharing no id with the previous one is a fresh show: start the meter at rest.
  const prev = new Set(infos.map((i) => i.id));
  if (!list.some((i) => prev.has(i.id))) resetMeter();
  infos = list.slice();
  pill.hidden = false;
  render();
  drawMeter();
  startPolling();
};
window.pillShow = (i: PillInfo) => window.pillSet?.([i]);
window.pillHidden = hideSelf;

stopBtn.addEventListener("click", () => { for (const i of infos) post({ type: "stop", id: i.id }); });

// Dragging the pill moves the native window: report the pointer's screen delta from where the press began.
let drag: { x: number; y: number } | null = null;
pill.addEventListener("pointerdown", (e) => {
  if ((e.target as HTMLElement).closest("button, .app, .chip")) return;
  drag = { x: e.screenX, y: e.screenY };
  pill.setPointerCapture(e.pointerId);
  post({ type: "drag", phase: "start", dx: 0, dy: 0 });
});
pill.addEventListener("pointermove", (e) => {
  if (!drag) return;
  post({ type: "drag", phase: "move", dx: e.screenX - drag.x, dy: e.screenY - drag.y });
});
const endDrag = (e: PointerEvent) => {
  if (!drag) return;
  post({ type: "drag", phase: "end", dx: e.screenX - drag.x, dy: e.screenY - drag.y });
  drag = null;
};
pill.addEventListener("pointerup", endDrag);
pill.addEventListener("pointercancel", endDrag);

// Tell the panel the page is listening (it pushes the current recording then), and for a plain browser tab
// show ?cid=<id> so the pill can be designed against a live recording.
post({ type: "ready" });
if (!INAPP) {
  const cid = new URLSearchParams(location.search).get("cid");
  if (cid) {
    window.pillSet?.(cid.split(",").filter(Boolean).map((id) => (
      { id, name: id, app: "", icon: null, canPause: true, mode: "audio" })));
  }
}
