// A CANVAS CLONE's own rows (bar-menus' canvasCloneOf): "Open as Canvas" — a
// clone's canvas workspace (/canvases/<env>/<name>, the live workbench frame)
// as a new tab of the workspace host, a window only outside one; a reference
// copy (team/public) or an old-layout canvas has no workspace page, so its
// canvas.toml in the chrome-free embed, in its canvas view — and
// "Download canvas", the folder as a .zip in ~/Downloads (download-folder-zip;
// the .fused export wants an app entry page a canvas does not have). One
// definition for the folder's menus (Listing) and its canvas.toml's (Preview,
// and the file's row), as an app's index.html wears the app menu.
import { useEffect, useState } from "react";
import { getConfig } from "@platform/lib/api";
import { canonFsPath } from "@platform/lib/path-url";
import { embedUrlForFsPath } from "@platform/lib/router";
import { openInNewTab } from "@platform/lib/workspace-bridge";
import { basename } from "@platform/lib/format";
import type { MenuEntry } from "@platform/ui/ContextMenu";
import { MenuIcons } from "@platform/ui/MenuIcons";
import { join } from "@apps/explorer/lib/fs-actions";
import { underCanvasRoot } from "@apps/explorer/lib/bar-menus";
import { downloadFolderZip } from "@apps/explorer/lib/download-folder-zip";

/** The canvas entry file every clone carries. */
export const CANVAS_ENTRY = "canvas.toml";

/** The row-kind probe's answer for an old-layout canvas folder (it has a
 *  canvas.toml) — never a real entry path. */
export const CANVAS_MARK = "\u0000canvas";

// A clone's workspace route, spelled by hand as apps/canvases' own
// canvasWorkspacePath (an app may not import another): a clone sits at
// `<fusedDir>/canvas/<env>/user/<name>`, with the CLI's env and name
// alphabets (canvasNameFromPath's). Null for a reference copy (team/public),
// an old-layout canvas, any folder outside the Fused folder, or while
// `fusedDir` is not known yet: those open the canvas.toml embed.
export function canvasWorkspaceHref(dir: string, fusedDir: string | undefined): string | null {
  const rel = underCanvasRoot(dir, fusedDir);
  const m = rel === null ? null : /^([a-z][a-z0-9-]{1,30})\/user\/([A-Za-z0-9_]+)$/.exec(rel);
  return m ? `/canvases/${m[1]}/${encodeURIComponent(m[2])}` : null;
}

/** `workspaceHref`: the clone's canvas workspace (canvasWorkspaceHref, or the
 *  rail's own env-checked door), else null for the canvas.toml embed. */
export function canvasMenuRows(
  dir: string,
  home: string | undefined,
  workspaceHref: string | null,
): { open: MenuEntry[]; share: MenuEntry[] } {
  const name = basename(dir);
  return {
    open: [
      {
        label: "Open as Canvas",
        icon: MenuIcons.open,
        title: "Open " + name + " in a new tab",
        onClick: () => {
          const url = workspaceHref ?? embedUrlForFsPath(join(dir, CANVAS_ENTRY), "?_mode=canvas");
          if (!openInNewTab(url)) window.open(url, "_blank", "noopener");
        },
      },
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
