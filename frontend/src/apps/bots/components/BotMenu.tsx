// The bot context menu (OpenBot chat.js openMenu, #cmenu) for the store's ui.menu request: right-click on a list row,
// or the preview header's ☰ (live, alignRight). Rows and icons come from menuIcons.tsx. Clamped into the window
// once laid out; closes on an outside click, Escape and window blur.
import { useEffect, useLayoutEffect, useRef } from "react";
import { cloneBot, deleteBot, exportBot, exportBotFile } from "../dialogs/actions";
import { askConfirm } from "../dialogs/ask";
import { api, expertApi, type Bot } from "../lib/api";
import { botStuck } from "../lib/derive";
import { openLive } from "../lib/cdp";
import { act, actExpert, botById, closeMenu, cur, errMsg, eventsOf, getState, markSeen, openDialog, select, showBanner, useBotsSelector } from "../state/store";
import { ignoreBot, retryBot, stuckNow } from "../state/stuck-actions";
import { menuItems, type MenuAction } from "./menuIcons";

export { exportBot };


export function runMenuAction(a: MenuAction, b: Bot): void {
  const id = b.id;
  if (b.expert) {
    if (a === "export") void exportBot(b);
    else if (a === "exportFile") openDialog({ kind: "exportBot", id });
    else if (a === "pin") void actExpert(() => expertApi.pin(id, !b.pinned));
    else if (a === "delete") void askConfirm(`Delete "${b.name}"?`, "It leaves the Bots list, and its folder moves to the experts' trash folder.").then((ok) => { if (ok) void actExpert(() => expertApi.remove(id)); });
    else openDialog({ kind: "settings", id });
    return;
  }
  // A red bot's Retry / Ignore (D1699): the banner's own presses (state/stuck-actions), its refusal in the page's
  // banner. Retry's text read again at the press: gone (the bot moved on), nothing is sent. On this page the send
  // says no page behind it (""), as the composer here does.
  if (a === "retry") {
    const text = stuckNow(id)?.retry;
    if (text) void retryBot(b, text, "").catch((e) => showBanner(errMsg(e)));
    return;
  }
  if (a === "ignore") { void ignoreBot(b).catch((e) => showBanner(errMsg(e))); return; }
  if (a === "pin") { void act(() => api.flag(id, { pinned: !b.pinned })); return; }
  if (a === "hide") { void act(() => api.flag(id, { hidden: !b.hidden })); return; }
  if (a === "read") { markSeen(id, b.seq); return; }
  if (a === "live") { openLive(id); return; }  // selects the bot, then OpenBot openFull()
  if (a === "clone") { void cloneBot(id); return; }  // shares this bot's logins
  if (a === "cloneCopy") { void cloneBot(id, false); return; }
  select(id);
  if (a === "exportFile") { exportBotFile(id); return; }
  if (a === "export") { void exportBot(cur()); return; }
  if (a === "delete") { void deleteBot(cur()); return; }
  openDialog({ kind: "settings", id, ...(a === "settings" ? {} : { tab: a }) });  // settings, or its Skills / Routines section
}

export function BotMenu() {
  const menu = useBotsSelector((s) => s.ui.menu);
  const b = useBotsSelector((s) => (menu ? s.bots.find((x) => x.id === menu.id) : undefined));
  // Its events too, so the Retry row follows the banner (lib/derive botStuck reads them).
  const evs = useBotsSelector(() => eventsOf(menu && b?.status === "error" ? menu.id : null));
  const stuck = botStuck(b, evs);
  const ref = useRef<HTMLDivElement>(null);
  // Clamp into the window once laid out (alignRight: x is the menu's right edge, anchored under a header button).
  useLayoutEffect(() => {
    const m = ref.current; if (!m || !menu) return;
    const r = m.getBoundingClientRect(), left = menu.alignRight ? menu.x - r.width : menu.x;
    m.style.left = Math.max(8, Math.min(left, innerWidth - r.width - 8)) + "px";
    m.style.top = Math.min(menu.y, innerHeight - r.height - 8) + "px";
  }, [menu, !!b, stuck?.retry, !!stuck]);  // Retry and Ignore arriving with a poll make it taller
  useEffect(() => {
    if (!menu) return;
    const onClick = (e: MouseEvent) => { if (!(e.target as Element).closest?.("#cmenu")) closeMenu(); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") closeMenu(); };
    // The opening click (the ☰ button) must not close it on its way up: listen from the next tick.
    const t = setTimeout(() => document.addEventListener("click", onClick), 0);
    document.addEventListener("keydown", onKey); window.addEventListener("blur", closeMenu);
    return () => { clearTimeout(t); document.removeEventListener("click", onClick); document.removeEventListener("keydown", onKey); window.removeEventListener("blur", closeMenu); };
  }, [menu]);
  return (
    <div id="cmenu" ref={ref} className={`cmenu${menu && b ? " show" : ""}`}>
      {menu && b ? menuItems(b, { ...menu, stuck }).map((it, i) => it === "hr" ? <hr key={i} /> : (
        <button key={it.a} data-a={it.a} className={it.danger ? "danger" : undefined} title={it.title} onClick={() => {
          closeMenu();
          const t = botById(menu.id) || getState().bots.find((x) => x.id === menu.id); if (!t) return;
          runMenuAction(it.a, t);
        }}>{it.icon}{it.label}</button>
      )) : null}
    </div>
  );
}
