// Shared pieces of the explorer and file-view tests.
//
// Seeding goes through tests/files.ts seedFolder(), wrapped in a fixture that
// deletes the folder after the test. Opening a file records it in the
// server's Recent files (/api/recents), which every later test on the shared
// server would see. Recents has no delete route, but it hides entries whose
// file is gone, so deleting the folder takes them out of the list.
import { rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { seedFolder as seed } from './files.ts';
import { test as base } from './fixtures.ts';

/** The name seedFolder() gives its folder by default: its tab and iframe title. */
export const PROJECT = 'project';

/** The explorer route for an absolute folder or file path. */
export function explorerPath(path: string): string {
  return `/explorer/view${path}`;
}

/** The shell's tab iframe for a folder or file, titled with its name. */
export function tabFrame(name: string): string {
  return `iframe[title="${name}"]`;
}

/** seedFolder() from files.ts: a new folder (`project` unless named) holding `files`; returns its path. */
export type SeedFolder = (files: Record<string, string>, name?: string) => string;

export const test = base.extend<{ seedFolder: SeedFolder }>({
  seedFolder: async ({}, use) => {
    const folders: string[] = [];
    try {
      await use((files, name) => {
        const folder = seed(files, name);
        folders.push(folder);
        return folder;
      });
    } finally {
      // The folder's parent is its own `<uuid>` dir.
      for (const folder of folders) rmSync(dirname(folder), { recursive: true, force: true });
    }
  },
});
