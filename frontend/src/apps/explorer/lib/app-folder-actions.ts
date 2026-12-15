// The folder verbs an app menu runs that need no listing behind them — one
// definition for the explorer (useFileOps) and the sidebar rail's app menu
// (shell/CurrentAppsSection `RailRowMenu`), so the two act alike.
import { copyEntry, getAppEntry, renameEntry, revealPath } from "@platform/lib/api";
import { canonFsPath } from "@platform/lib/path-url";
import { embedUrlForFsPath } from "@platform/lib/router";
import { openInNewTab } from "@platform/lib/workspace-bridge";
import { basename } from "@platform/lib/format";
import { notify } from "@platform/lib/notifications";
import {
  dirname,
  freeDuplicatePath,
  friendlyFsError,
  join,
  remapClipboardPath,
} from "@apps/explorer/lib/fs-actions";
import { recordFsOp } from "@apps/explorer/lib/fs-undo";

/** Reveal in Finder; a failure is an error toast. */
export function revealInFinder(path: string, select = false): void {
  revealPath(path, { select }).catch((e) =>
    notify({ title: friendlyFsError(e, { verb: "reveal", name: basename(path) }), tone: "error" }),
  );
}

/** An app folder's entry page in the embed, in a new tab — the same door as
 *  Open as App. Nothing when the folder has no entry page. */
export function openAppTab(dir: string): void {
  void getAppEntry(dir).then(
    (r) => {
      if (!r.entry) return;
      const url = embedUrlForFsPath(canonFsPath(r.entry));
      if (!openInNewTab(url)) window.open(url, "_blank", "noopener");
    },
    () => {
      /* the copy is made; opening it is a convenience */
    },
  );
}

/** Duplicate app away from a listing: the first free "… copy" name in the
 *  parent, a toast naming it, and the copy opened as an app. */
export async function duplicateApp(dir: string): Promise<void> {
  try {
    const dst = await freeDuplicatePath(dirname(dir), basename(dir), true);
    await copyEntry(dir, dst);
    notify({ title: `Duplicated as ${basename(dst)}`, tone: "info" });
    openAppTab(dst);
  } catch (e) {
    notify({ title: friendlyFsError(e, { verb: "duplicate", name: basename(dir) }), tone: "error" });
  }
}

/** Rename a folder in place: undoable (lib/fs-undo) and the clipboard
 *  repointed. Resolves to the new path; rejects with the server's error. */
export async function renameFolder(dir: string, name: string): Promise<string> {
  const dst = join(dirname(dir), name);
  await renameEntry(dir, dst);
  recordFsOp({ kind: "rename", pairs: [{ from: dir, to: dst }] });
  remapClipboardPath(dir, dst);
  return dst;
}
