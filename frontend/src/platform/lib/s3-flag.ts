// The "Fused Workbench S3 index" experimental flag (`s3_index_enabled`,
// shell/prefs.py), in platform so the explorer, the shell and the chats read
// one answer. The S3 feature is on only with Fused Workbench on too (the
// server's `s3_index_enabled()` gate): `useS3IndexFlag` is both, and every S3
// surface (the S3 page and tile, "All S3", the S3 search group, a typed
// `s3://`, the chat's S3 links) reads it.
//
// The same module-level cache + subscribe shape as experts-flag.ts for the
// flag itself: one read per page load through the single-flight
// `getPrefsShared`, a generation guard so a read that departed before a
// publish cannot overwrite it, `publishS3IndexFlag` for the Preferences
// toggle, and a write in another window lands like a publish. The Workbench
// half is canvases-flag.ts, which hears its own toggle.
//
// DEFAULT OFF: "not read yet" and "off" are the same answer, so nothing S3 is
// ever drawn or asked for before the server has said both are on.
import { useEffect, useState } from "react";
import { getPrefsShared, onPrefsWrittenElsewhere } from "@platform/lib/api";
import { canvasesFlagNow, publishCanvasesFlag, useCanvasesFlag } from "@platform/lib/canvases-flag";

let enabled = false;
let reading: Promise<void> | null = null;
let generation = 0;
const listeners = new Set<(v: boolean) => void>();

function set(next: boolean) {
  if (enabled === next) return;
  enabled = next;
  for (const listener of [...listeners]) listener(next);
}

let following = false;
/** The flag's first answer (or the one published since). */
export function readS3IndexFlag(): Promise<void> {
  if (!following) {
    // Either switch flipped in another window lands like a publish here.
    following = true;
    onPrefsWrittenElsewhere((p) => {
      if (p.s3_index !== undefined) publishS3IndexFlag(p.s3_index.enabled === true);
      if (p.canvases !== undefined) publishCanvasesFlag(p.canvases.enabled === true);
    });
  }
  if (reading) return reading;
  const departed = generation;
  reading = getPrefsShared()
    .then((p) => {
      if (generation === departed) set(p?.s3_index?.enabled === true);
    })
    .catch(() => {
      // A failed read is not an answer: stay where we are and let the next mount retry.
      if (generation === departed) reading = null;
    })
    .then(() => {});
  return reading;
}

/** Hand over a known-fresh answer for the flag alone (the toggle's PUT reply). */
export function publishS3IndexFlag(on: boolean): void {
  generation += 1;
  reading = Promise.resolve();
  set(on === true);
}

/** Whether the S3 feature is on right now (the flag AND Fused Workbench), for
 *  code outside React. False until both have been read. */
export function s3IndexEnabledNow(): boolean {
  return enabled && canvasesFlagNow();
}

/** Subscribe: the S3 feature is on (the flag AND Fused Workbench). Off until
 *  both reads land. */
export function useS3IndexFlag(): boolean {
  const workbench = useCanvasesFlag();
  const [current, setCurrent] = useState<boolean>(() => enabled);
  useEffect(() => {
    listeners.add(setCurrent);
    setCurrent(enabled);
    void readS3IndexFlag();
    return () => {
      listeners.delete(setCurrent);
    };
  }, []);
  return workbench && current;
}
