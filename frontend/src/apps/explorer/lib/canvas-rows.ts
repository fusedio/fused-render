// A CANVAS CLONE's own rows (bar-menus' canvasCloneOf): "Open as Canvas" — the
// clone's canvas.toml in the chrome-free embed, in its canvas view — and
// "Download canvas", the folder as a .zip in ~/Downloads (download-folder-zip;
// the .fused export wants an app entry page a canvas does not have). One
// definition for the folder's menus (Listing) and its canvas.toml's (Preview,
// and the file's row), as an app's index.html wears the app menu.
import { useEffect, useState } from "react";
import { getConfig } from "@platform/lib/api";
import { canonFsPath } from "@platform/lib/path-url";
import { embedUrlForFsPath } from "@platform/lib/router";
import { basename } from "@platform/lib/format";
import type { MenuEntry } from "@platform/ui/ContextMenu";
import { MenuIcons } from "@platform/ui/MenuIcons";
import { join } from "@apps/explorer/lib/fs-actions";
import { downloadFolderZip } from "@apps/explorer/lib/download-folder-zip";

/** The canvas entry file every clone carries. */
export const CANVAS_ENTRY = "canvas.toml";

/** The row-kind probe's answer for an old-layout canvas folder (it has a
 *  canvas.toml) — never a real entry path. */
export const CANVAS_MARK = "\u0000canvas";

export function canvasMenuRows(dir: string, home: string | undefined): { open: MenuEntry[]; share: MenuEntry[] } {
  const name = basename(dir);
  return {
    open: [
      {
        label: "Open as Canvas",
        icon: MenuIcons.open,
        title: "Open " + name + " in a new tab, without the sidebar and toolbar",
        onClick: () => void window.open(embedUrlForFsPath(join(dir, CANVAS_ENTRY), "?_mode=canvas"), "_blank", "noopener"),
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
