// "Download canvas": a canvas clone has no app entry page, so the `.fused`
// export behind Download app refuses it. It goes to ~/Downloads as a plain
// `.zip` instead — the explorer's own Compress (POST /api/fs/compress), aimed
// at Downloads under the first free name, with a toast that can reveal it.
import { compressEntry, mkdir, revealPath } from "@platform/lib/api";
import { basename } from "@platform/lib/format";
import { notify } from "@platform/lib/notifications";
import { freeArchivePath, friendlyFsError, join } from "@apps/explorer/lib/fs-actions";

export async function downloadFolderZip(dir: string, name: string, home: string): Promise<void> {
  try {
    const downloads = join(home, "Downloads");
    // A home with no Downloads yet gets one (as Download app's export does);
    // one already there refuses the mkdir, which is fine.
    await mkdir(downloads).catch(() => {});
    const dst = await freeArchivePath(downloads, name, ".zip");
    await compressEntry(dir, "zip", dst);
    notify({
      title: `Saved ${basename(dst)} to Downloads`,
      tone: "info",
      action: { label: "Reveal", onClick: () => void revealPath(dst).catch(() => {}) },
    });
  } catch (e) {
    notify({ title: friendlyFsError(e, { verb: "compress", name }), tone: "error" });
  }
}
