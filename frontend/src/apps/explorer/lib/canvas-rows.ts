// A CANVAS FOLDER's own rows (bar-menus' canvasCloneOf), ONE
// definition for every surface that shows a canvas's menu (owner, 2026-12-14):
// the folder's Canvas-mode kebab (shell/CanvasFolder), its listing-mode kebab,
// background and crumb bar (Listing), its row in the parent listing, its
// canvas.toml's kebab and row (Preview, Listing) and the rail's row
// (CurrentAppsSection). bar-menus' entryMenu arranges them:
//
//   Open as Canvas · Open in Workbench | Download canvas |
//   Reveal in Finder · Send to bot…
//
// Where the bar shows the folder's Canvas | Listing switch, the folder's own
// menus leave out "Open as Canvas": the switch is it (owner, 2026-12-14).
//
// "Open as Canvas" opens the canvas in THIS tab, making it a live clone first
// when it is not one (openCanvasHere). "Open in Workbench" opens the hosted
// workbench's own page of the canvas in a new browser tab. "Download canvas"
// is the folder as a .zip in ~/Downloads (download-folder-zip; the .fused
// export wants an app entry page a canvas does not have).
import { createElement, useEffect, useState } from "react";
import { getConfig, getJson } from "@platform/lib/api";
import {
  canvasWorkspaceOpenUrl,
  canvasWorkspacePath,
  cloneCanvas,
  copyCanvas,
  copyName,
  listCanvasRows,
  rememberedHandle,
  startSyncForOpen,
  workbenchWebUrl,
} from "@platform/lib/canvas-open";
import { dismissPopup, getPopupNotification, notify } from "@platform/lib/notifications";
import { canonFsPath } from "@platform/lib/path-url";
import { navigateUrl, urlForFsPath } from "@platform/lib/router";
import { openShareBot } from "@platform/lib/share-bot";
import { basename } from "@platform/lib/format";
import type { MenuEntry } from "@platform/ui/ContextMenu";
import { FusedMark } from "@platform/ui/FusedMark";
import { MenuIcons } from "@platform/ui/MenuIcons";
import { join } from "@apps/explorer/lib/fs-actions";
import { downloadFolderZip } from "@apps/explorer/lib/download-folder-zip";
import { canvasScopeOf, revealRow } from "@apps/explorer/lib/bar-menus";
import { revealInFinder } from "@apps/explorer/lib/app-folder-actions";
import { shareBotRow } from "@apps/explorer/lib/share-bot-row";

/** The canvas entry file every clone carries. */
export const CANVAS_ENTRY = "canvas.toml";

// What the server knows of a canvas folder (GET /api/canvases/clone-of):
// `canvas` its workspace page when it has one, `open` how to make it a live
// clone when it has none, `web` the hosted workbench page's parts.
export interface CanvasFolderInfo {
  canvas: { env: string; name: string } | null;
  open: { how: "copy"; env: string; name: string; id: string } | null;
  web: { base: string; name: string; handle: string | null } | null;
  signed_in: boolean;
}

// Per folder, for a short while: a menu asks when it is BUILT, so its click
// usually finds the answer here and "Open in Workbench" opens synchronously,
// inside the click's own activation (a window opened after an await may be
// refused). "Open as Canvas" always asks afresh.
const INFO_TTL_MS = 30_000;
const infoCache = new Map<string, { at: number; value: Promise<CanvasFolderInfo | null>; done?: CanvasFolderInfo | null }>();

export function canvasFolderInfo(dir: string, fresh = false): Promise<CanvasFolderInfo | null> {
  const hit = infoCache.get(dir);
  if (!fresh && hit && Date.now() - hit.at < INFO_TTL_MS) return hit.value;
  const entry: { at: number; value: Promise<CanvasFolderInfo | null>; done?: CanvasFolderInfo | null } = {
    at: Date.now(),
    value: Promise.resolve(null),
  };
  entry.value = getJson<Partial<CanvasFolderInfo>>("/api/canvases/clone-of?path=" + encodeURIComponent(dir)).then(
    (r) => {
      const info: CanvasFolderInfo = {
        canvas: r.canvas ?? null,
        open: r.open ?? null,
        web: r.web ?? null,
        signed_in: !!r.signed_in,
      };
      entry.done = info;
      return info;
    },
    // Offline / a failed probe: the folder view stays usable, nothing cached.
    () => {
      if (infoCache.get(dir) === entry) infoCache.delete(dir);
      return null;
    },
  );
  infoCache.set(dir, entry);
  return entry.value;
}

// The canvas page (/canvases/<env>/<name>) when the server says the folder is
// a canvas under a known environment's `user/` (a reference copy there is
// adopted by that page), else null.
export async function canvasWorkbenchUrl(dir: string): Promise<string | null> {
  const info = await canvasFolderInfo(dir, true);
  return info?.canvas ? canvasWorkspacePath(info.canvas.env, info.canvas.name) : null;
}

// The hosted workbench's page of the canvas, or null: the handle is the
// server's (the marker's owner, a cached whoami), else the one the canvas
// page remembers for the environment.
function webUrlOf(info: CanvasFolderInfo | null | undefined): string | null {
  if (!info?.web) return null;
  const env = info.canvas?.env ?? info.open?.env;
  const handle = info.web.handle ?? (env ? rememberedHandle(env) : null);
  return handle ? workbenchWebUrl(info.web.base, handle, info.web.name) : null;
}

function openWeb(url: string): void {
  window.open(url, "_blank", "noopener,noreferrer");
}

function openInWorkbench(dir: string, known: string | null | undefined): void {
  const name = basename(dir);
  const url = known ?? webUrlOf(infoCache.get(dir)?.done);
  if (url) return openWeb(url);
  void canvasFolderInfo(dir, true).then((info) => {
    const fresh = webUrlOf(info);
    if (fresh) return openWeb(fresh);
    notify({
      title: info && !info.signed_in ? `Sign in to Fused to open ${name} in Workbench` : `${name}'s Workbench address is not known yet`,
      detail: info && !info.signed_in ? undefined : "Open it as a canvas once, then try again.",
      tone: "error",
    });
  });
}

// One open at a time per folder: a second click while the copy runs is no
// second copy.
const opening = new Set<string>();

// "OPEN AS CANVAS" — always the canvas, in THIS tab (owner, 2026-12-14; D1662):
//   a `user/<name>` clone or reference copy  its canvas page, which adopts a
//                                            reference copy (PR #2882)
//   a team/public reference copy             copied into the account as
//                                            `<name>_copy` — or that copy,
//                                            when the account has it — as
//                                            its card on the Canvases page
//                                            does, then cloned and opened
//   a clone at an old layout's path          cloned (the server moves a
//                                            pre-D1476 one first) and opened
// Progress and failures are notifications; a canvas that cannot be opened
// (signed out, a failed copy or clone, canvases off, a failed probe) shows
// its canvas.toml's Preview instead, so the click never does nothing.
export async function openCanvasHere(dir: string): Promise<void> {
  if (opening.has(dir)) return;
  opening.add(dir);
  try {
    await openCanvasIn(dir);
  } finally {
    opening.delete(dir);
  }
}

async function openCanvasIn(dir: string): Promise<void> {
  const name = basename(dir);
  const preview = () => void navigateUrl(urlForFsPath(join(dir, CANVAS_ENTRY), "?_mode=canvas"), { stay: true });
  const info = await canvasFolderInfo(dir, true);
  // `?show=canvas`: the canvas's tab may exist already, left in its Listing
  // mode (one tab per canvas page); the page spends the ask and shows the
  // canvas (canvas-open's CANVAS_SHOW_PARAM).
  if (info?.canvas) {
    void navigateUrl(canvasWorkspaceOpenUrl(info.canvas.env, info.canvas.name), { stay: true });
    return;
  }
  if (!info) {
    // The probe itself failed (offline, server error): say so, then Preview.
    notify({ title: `Could not open ${name} as a canvas`, detail: "Fused could not be reached.", tone: "error" });
    return preview();
  }
  const make = info.open;
  if (!make) return preview();
  if (!info.signed_in) {
    notify({ title: `Sign in to Fused to open ${name} as a canvas`, tone: "error" });
    return preview();
  }
  // Said at once and kept up until the canvas opens: the account's list
  // alone can take seconds and the copy ~20 s, while a notice pops for 2.5 s
  // — the click must never look like it did nothing.
  const progress = standingNotice(`Cloning ${name}…`);
  try {
    const target = await copyIntoAccount(make.env, make.id, make.name, progress.step);
    progress.step(`Opening ${target}…`);
    // A no-op on a canvas that is a clone already (the server's own rule).
    await cloneCanvas(make.env, target);
    await startSyncForOpen(make.env, target);
    progress.done();
    void navigateUrl(canvasWorkspaceOpenUrl(make.env, target), { stay: true });
  } catch (e) {
    progress.done();
    notify({ title: `Could not open ${name} as a canvas`, detail: (e as Error).message, tone: "error" });
    preview();
  }
}

// How often a standing notice is re-armed: inside a popup's 2.5 s life.
const NOTICE_REARM_MS = 1500;

// One info notice for a multi-step open: shown now, retitled per step,
// re-armed (notify's replaceId) until `done` takes it down. Only while it is
// still the card on screen: once the user closed it, or another notice took
// its place, it stays down — neither a re-arm nor a later step brings it back.
function standingNotice(title: string): { step: (title: string) => void; done: () => void } {
  let current = title;
  let id = notify({ title: current, tone: "info" });
  const onScreen = () => {
    const live = getPopupNotification();
    return !!live && live.id === id && !live.leaving;
  };
  const show = () => {
    if (onScreen()) id = notify({ title: current, tone: "info" }, id);
  };
  const timer = setInterval(show, NOTICE_REARM_MS);
  return {
    step: (next) => {
      current = next;
      show();
    },
    done: () => {
      clearInterval(timer);
      dismissPopup(id);
    },
  };
}

// The account's copy of a team/public canvas: its `<name>_copy` when the
// account already has one (opened, not copied again), else a fresh copy under
// the first free copy name (Canvases.tsx runCopy's rule; a 409 — the name was
// taken after all — picks again from a fresh list, once). `step` retitles the
// open's standing notice while the copy runs.
async function copyIntoAccount(
  env: string,
  id: string,
  name: string,
  step: (title: string) => void,
): Promise<string> {
  // The name a first copy gets (copyName truncates long names), so a copy
  // made earlier is found again rather than copied a second time.
  const first = copyName(name, new Set()).toLowerCase();
  const existing = (list: { name: string }[]) => list.find((c) => c.name.toLowerCase() === first)?.name;
  const lower = (list: { name: string }[]) => new Set(list.map((c) => c.name.toLowerCase()));
  let own = (await listCanvasRows(env)).canvases;
  const had = existing(own);
  if (had) return had;
  step(`Copying ${name} into your canvases…`);
  let target = copyName(name, lower(own));
  try {
    await copyCanvas(env, id, target);
  } catch (e) {
    if ((e as { status?: number }).status !== 409) throw e;
    own = (await listCanvasRows(env, true)).canvases;
    const now = existing(own);
    if (now) return now;
    target = copyName(name, lower(own));
    await copyCanvas(env, id, target);
  }
  return target;
}

// `.../canvas/<env>/<team|public>/<name>` read from the path alone, for a
// menu built before <fused_dir> is known (Listing and the rail never mount
// useFusedDir).
function referenceScopeOf(dir: string): "team" | "public" | null {
  const parts = dir.replace(/\/+$/, "").split("/");
  const scope = parts[parts.length - 2];
  if (parts[parts.length - 4] !== "canvas") return null;
  return scope === "team" || scope === "public" ? scope : null;
}

export interface CanvasMenuOptions {
  /** No "Open as Canvas": the bar shows the Canvas | Listing switch. */
  here?: boolean;
  /** The workbench page's URL when the caller already knows it. */
  webUrl?: string | null;
  /** Send to bot… is offered (useBotsAvailable). */
  bots?: boolean;
}

export function canvasMenuRows(
  dir: string,
  home: string | undefined,
  opts: CanvasMenuOptions = {},
): { open: MenuEntry[]; share: MenuEntry[]; reveal: MenuEntry[]; bot: MenuEntry[] } {
  const name = basename(dir);
  // Asked now, so the click finds it (see infoCache).
  void canvasFolderInfo(dir);
  // A team or public reference copy has no "Open in Workbench": its hosted
  // page is `/workbench/<owner>/<name>` and its marker does not name the
  // owner (the account's own canvases are under its own handle). Everywhere
  // else the URL can be known, so the row stays; a click that still finds
  // none (never signed in) says so.
  const scope = canvasScopeOf(dir, cachedFusedDir) ?? referenceScopeOf(dir);
  const reference = scope === "team" || scope === "public";
  const web = reference ? [] : [
    {
      label: "Open in Workbench",
      icon: createElement(FusedMark, { size: 16 }),
      title: "Open " + name + " in the Fused workbench, in your browser",
      onClick: () => openInWorkbench(dir, opts.webUrl),
    },
  ];
  return {
    open: [
      ...(opts.here
        ? []
        : [
            // A team or public canvas is not the account's: the row says
            // what it does — copies it in, then opens the copy (owner,
            // 2026-12-14).
            reference
              ? {
                  label: "Clone canvas",
                  icon: MenuIcons.duplicate,
                  title: "Copy " + name + " into your canvases and open it",
                  onClick: () => void openCanvasHere(dir),
                }
              : {
                  label: "Open as Canvas",
                  icon: MenuIcons.open,
                  title: "Open " + name + " as a canvas in this tab",
                  onClick: () => void openCanvasHere(dir),
                },
          ]),
      ...web,
    ],
    share: home
      ? [
          {
            label: "Download canvas",
            icon: MenuIcons.download,
            title: "Save " + name + " to Downloads as a .zip",
            onClick: () => void downloadFolderZip(dir, name, home),
          },
        ]
      : [],
    reveal: revealRow(() => revealInFinder(dir, true)),
    bot: shareBotRow({
      botsAvailable: !!opts.bots,
      isDir: true,
      onClick: () => openShareBot({ path: dir, name, isDir: true }),
    }),
  };
}

// <fused_dir>, read once per document (/api/config) — what canvasCloneOf
// needs to tell a clone by its path. A failed read is retried a few times,
// spaced out, by a mounted reader (a request in flight is shared).
let cachedFusedDir: string | undefined;
let fusedDirRead: Promise<void> | null = null;
const FUSED_DIR_RETRIES = 3;
const FUSED_DIR_RETRY_MS = 2000;
export function useFusedDir(): string | undefined {
  const [dir, setDir] = useState(cachedFusedDir);
  useEffect(() => {
    if (cachedFusedDir !== undefined) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = (left: number) => {
      fusedDirRead ??= getConfig().then(
        (c) => {
          if (typeof c.fused_dir === "string") cachedFusedDir = canonFsPath(c.fused_dir);
        },
        () => {
          fusedDirRead = null;
        },
      );
      void fusedDirRead.then(() => {
        if (!alive) return;
        if (cachedFusedDir !== undefined) setDir(cachedFusedDir);
        else if (left > 0) timer = setTimeout(() => read(left - 1), FUSED_DIR_RETRY_MS);
      });
    };
    read(FUSED_DIR_RETRIES);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, []);
  return dir;
}
