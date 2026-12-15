// Seeding real folders and files for the explorer, file views and apps.
//
// Two things make a recorded `agent.act` replay on any machine and any day:
//
// - The explorer's row names carry the Modified date ("data 1/15/26, 12:00 PM"),
//   and a recording targets a row by that name. So every seeded entry INSIDE
//   the folder gets one pinned mtime (the config pins the browser to en-US/UTC).
// - Replay compares the page route it starts on. A path segment only counts as
//   a per-run id when it looks like one, so the folder lives at a fixed
//   `/tmp/fused-render-e2e-seeded/<uuid>/<name>`: same shape on macOS and CI,
//   the uuid is always read as an id, and the folder's own name is stable (it is
//   also the tab's title, `iframe[title="<name>"]`).
//
// The folder itself is not pinned: e2e.config.ts prunes `fused-render-e2e-*`
// dirs older than a day, and a pinned parent would be pruned mid-run.
import { mkdirSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';

/** The mtime every seeded file and subfolder gets. */
export const SEEDED_MTIME = new Date('2026-01-15T12:00:00Z');

/** Where seeded folders go. A fixed path, not os.tmpdir() (which differs per machine). */
export const SEED_ROOT = '/tmp/fused-render-e2e-seeded';

/** Drop seeded folders from runs more than a day old (their uuid dir is never pinned). */
function pruneOldSeeds(): void {
  const cutoff = Date.now() - 24 * 3600 * 1000;
  let entries: string[] = [];
  try {
    entries = readdirSync(SEED_ROOT);
  } catch {
    return; // Nothing seeded yet.
  }
  for (const entry of entries) {
    const dir = join(SEED_ROOT, entry);
    try {
      if (statSync(dir).mtimeMs < cutoff) rmSync(dir, { recursive: true, force: true });
    } catch {
      // Gone already.
    }
  }
}

/**
 * A new folder named `name` holding `files` (relative path → text), every
 * entry's mtime pinned to SEEDED_MTIME. Returns its absolute path; open it with
 * `app.open('/explorer/view' + folder)`.
 */
export function seedFolder(files: Record<string, string>, name = 'project'): string {
  pruneOldSeeds();
  const folder = join(SEED_ROOT, randomUUID(), name);
  mkdirSync(folder, { recursive: true });
  const dirs = new Set<string>();
  for (const [rel, text] of Object.entries(files)) {
    const path = join(folder, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    for (let d = dirname(path); d !== folder && d.startsWith(folder); d = dirname(d)) dirs.add(d);
    utimesSync(path, SEEDED_MTIME, SEEDED_MTIME);
  }
  // Subfolders last, deepest first: writing a child bumps its parent's mtime.
  for (const d of [...dirs].sort((a, b) => b.length - a.length)) utimesSync(d, SEEDED_MTIME, SEEDED_MTIME);
  return folder;
}
