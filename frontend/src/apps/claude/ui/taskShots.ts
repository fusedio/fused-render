// THE CHAT'S ATTACHMENTS, COPIED INTO THE TASK-SHOTS DIR.
//
// The backend refuses any `attachments` path outside `schedule.shots_dir()`
// (~/.fused-render/task-shots), and a chat attachment lives in the claude
// template's tempdir-rooted shots dir on a 12 h TTL — so the path itself cannot
// travel. The bytes do: read the file back through /api/fs/raw (the same URL the
// chip's own thumbnail is drawn from) and put it up through the endpoint the
// task form's own drop and paste already use, which is what makes the two kinds
// of attachment indistinguishable once they are on a task.
//
// Lived in the calendar button's module (SchedButton.tsx) until the button went
// (Akshil, 2026-11-29: the composer's When pill schedules in place). Its readers
// stayed: the held draft's save, a queued send, a dragged draft row, and the
// When pill's own scheduled send.
//
// PENDING CHIPS ARE NOT PART OF THIS, for `take()`'s reason: their bytes are
// still on their way, so there is nothing to copy.
//
// ONE FAILURE COSTS ONE ATTACHMENT. `allSettled` and not `all`: a pruned file or
// a refused upload must not take the others with it. A caller for whom a
// missing file is not acceptable compares the counts (the scheduled send does).
import { rawUrl, uploadTaskShot } from "@platform/lib/api";
import type { DraftAttachment } from "@platform/lib/drafts";
import { canonFsPath } from "@platform/lib/path-url";
import type { Attachment } from "../shots/types";

/** The name a chip falls back to when the attachment carried none. */
export function basenameOf(path: string): string {
  const p = canonFsPath(path);
  const cut = p.lastIndexOf("/");
  return (cut === -1 ? p : p.slice(cut + 1)) || path;
}

export async function copyToTaskShots(
  items: readonly Attachment[],
): Promise<DraftAttachment[]> {
  const carry = items.filter((a) => !a.pending && !!a.view);
  if (!carry.length) return [];
  const done = await Promise.allSettled(
    carry.map(async (att): Promise<DraftAttachment> => {
      const view = att.view as string;
      const name = att.name || basenameOf(view);
      const res = await fetch(rawUrl(view));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const up = await uploadTaskShot(new File([blob], name, { type: blob.type }));
      return { path: up.path, name, kind: up.kind === "image" ? "image" : "file" };
    }),
  );
  // IN THE TRAY'S OWN ORDER, which `allSettled` preserves: the chips on the task
  // read left to right the way the chips in the composer did.
  return done.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
}
