// Fixtures for the chat scenarios: a scripted `claude` instead of the real one.
//
// The server runs every `claude` through e2e/fake-claude/claude (wired in
// e2e.config.ts). A run in a folder the test scripted plays that script: no
// model, no API key, the same transcript every time, so these tests are not
// tagged `claude` and run in CI without a key. A run in any other folder is
// the real CLI. The script format is documented at the top of the fake.
//
// A chat's session stays alive for 30 s after its turn (the session host's
// idle reap), and the sidebar counts it as running all that time, so the next
// test would start on "Tasks — 2 running". Each scripted folder's task is
// stopped and deleted afterwards (`dropTasks`). The stop goes through the fake
// (`<key>.stop`). Any scheduled message on the folder (the comeback a usage
// limit books) is cancelled first. Script files a killed run left behind are
// pruned when the next test scripts a folder.
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { FAKE_CLAUDE_DIR, fakeClaudeEnv } from '../app-env.ts';
import { PROJECT, explorerPath, test as base } from './explorer-helpers.ts';

export { PROJECT } from './explorer-helpers.ts';

/** An AskUserQuestion question, in the tool's own input shape. */
export type Question = {
  question: string;
  header: string;
  multiSelect: boolean;
  options: { label: string; description: string }[];
};

/** One step of a scripted turn (see e2e/fake-claude/claude for each). */
export type Step =
  | { text: string }
  | { tool: string; input: Record<string, unknown>; output: string; error?: boolean }
  | { ask: Question[] }
  | { wait: true }
  | { result: Record<string, unknown> }
  | { apiError: string; error?: string; api_error?: string; status?: number }
  | { sleep: number }
  | { raw: Record<string, unknown> }
  | { limit: string; resetsIn?: number; kind?: 'five_hour' | 'seven_day' | 'overage' }
  | { background: string; command?: string }
  | { wake: string | { summary: string; status?: string } }
  | { subagent: string; prompt?: string }
  | { subagentWork: string; jobs?: string[]; permissionCheck?: boolean }
  | { echoAfter: number }
  | { hold: string };

/** A line of the fake's log for one folder. */
export type FakeLogRow = {
  argv?: string[];
  user?: string;
  answers?: Record<string, string>;
  denied?: string;
  control?: string;
};

export type FakeClaude = {
  /**
   * Script every `claude` run whose cwd is `folder` (a chat or task on it).
   * The first user message plays `turns[0]`, the next `turns[1]`, and so on,
   * across process restarts. Call it before the chat starts.
   *
   * @example
   * const folder = seedFolder({ 'notes.md': '# Notes\n' });
   * fakeClaude.script(folder, [[{ text: 'Hello.' }, { result: {} }]]);
   */
  script(folder: string, turns: Step[][]): void;
  /** Let a `{ hold: name }` step in `folder`'s script play on. */
  release(folder: string, name: string): void;
  /** What the fake saw in `folder` so far: argv, user messages, answers. */
  log(folder: string): FakeLogRow[];
};

/** The fake's key for a folder: sha256 of its real path, as the fake computes it from its cwd. */
function key(folder: string): string {
  return createHash('sha256').update(realpathSync(folder)).digest('hex').slice(0, 16);
}

const FUSED = { 'X-Fused': '1', 'Content-Type': 'application/json' };

/** Stop and delete every task on `folders`; a live one refuses delete (409) until its run is gone. */
/**
 * Delete every task on `folders` (by target or project). A live one refuses
 * delete (409): the cancel asked for then finds no run for a task on /tmp
 * (its target is the CLI's realpath /private/tmp), so what frees it is the
 * run ending, by the fake's `<key>.stop` or, on the real `claude`, the
 * session host's 30 s idle reap; hence the retry until `timeoutMs`.
 */
export async function dropTasks(baseUrl: string, folders: string[], timeoutMs = 20_000): Promise<void> {
  const mine = new Set(folders.flatMap((f) => [f, realpathOr(f)]));
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await fetch(new URL('/api/tasks', baseUrl));
    const { tasks } = (await res.json()) as { tasks: { key: string; target: string; project?: string }[] };
    const left = tasks.filter((t) => mine.has(t.target) || mine.has(realpathOr(t.target)) || (t.project && mine.has(t.project)));
    if (!left.length) return;
    if (Date.now() > deadline) throw new Error(`could not delete tasks ${left.map((t) => t.key).join(', ')}`);
    for (const { key } of left) {
      const del = await fetch(new URL('/api/tasks/delete', baseUrl), {
        method: 'POST',
        headers: FUSED,
        body: JSON.stringify({ key }),
      });
      if (del.status === 409) {
        await fetch(new URL(`/api/tasks/${encodeURIComponent(key)}/cancel`, baseUrl), { method: 'POST', headers: FUSED });
      }
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** Create a task on `target` that runs `prompt` now (POST /api/tasks/create). */
export async function createTask(baseUrl: string, task: { title: string; prompt: string; target: string }): Promise<void> {
  const res = await fetch(new URL('/api/tasks/create', baseUrl), { method: 'POST', headers: FUSED, body: JSON.stringify(task) });
  if (!res.ok) throw new Error(`/api/tasks/create answered ${res.status}: ${await res.text()}`);
}

/** The status (`in_progress`, `done`, `blocked`, ...) of the task on `folder`, or '' when it has none. */
export async function taskStatus(baseUrl: string, folder: string): Promise<string> {
  const res = await fetch(new URL('/api/tasks', baseUrl));
  const { tasks } = (await res.json()) as { tasks: { target: string; status: string }[] };
  const mine = new Set([folder, realpathOr(folder)]);
  return tasks.find((t) => mine.has(t.target) || mine.has(realpathOr(t.target)))?.status ?? '';
}

/** Every scheduled message on `folder` (the comeback a usage limit books, say). */
export async function scheduledOn(baseUrl: string, folder: string): Promise<{ id: string; state: string; title?: string }[]> {
  const res = await fetch(new URL('/api/schedule', baseUrl));
  const { entries } = (await res.json()) as { entries: { id: string; target: string; state: string; title?: string }[] };
  const mine = new Set([folder, realpathOr(folder)]);
  return entries.filter((e) => mine.has(e.target) || mine.has(realpathOr(e.target)));
}

/** Cancel every pending scheduled message on `folders` (a usage limit books a comeback). */
async function dropSchedule(baseUrl: string, folders: string[]): Promise<void> {
  const mine = new Set(folders);
  const res = await fetch(new URL('/api/schedule', baseUrl));
  const { entries } = (await res.json()) as { entries: { id: string; target: string }[] };
  for (const { id, target } of entries) {
    if (!mine.has(target) && !mine.has(realpathOr(target))) continue;
    // 404 for one already sent or cancelled: nothing left to stop.
    await fetch(new URL('/api/schedule/cancel', baseUrl), { method: 'POST', headers: FUSED, body: JSON.stringify({ id }) });
  }
}

/** Files of runs whose test was killed before its teardown (an hour is far past any test). */
function pruneStale(): void {
  const cutoff = Date.now() - 3600_000;
  for (const name of readdirSync(FAKE_CLAUDE_DIR)) {
    const path = join(FAKE_CLAUDE_DIR, name);
    try {
      if (statSync(path).mtimeMs < cutoff) rmSync(path, { force: true });
    } catch {
      // Gone already.
    }
  }
}

function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export const test = base.extend<{
  fakeClaude: FakeClaude;
  /**
   * Opens the explorer on `folder` and its side-panel chat ("New task on
   * project"), and waits until the panel and the sidebar have settled, so an
   * `agent.act` that follows records only its own changes. Plain steps: the
   * route holds the folder's path.
   */
  openChat: (folder: string) => Promise<void>;
}>({
  openChat: async ({ app, screen }, use) => {
    await use(async (folder) => {
      await app.open(explorerPath(folder));
      await screen.getByRole('button', `New task on ${PROJECT}`).click();
      await screen.getByRole('complementary', 'Side panel').getByRole('combobox', 'Ask Claude about this folder…').waitFor();
      // The sidebar's pinned bots (the server seeds Super Bot, pinned) load
      // late; landing inside a recorded goal, they would end up in its recording.
      await screen.getByRole('list', 'Pinned bots').waitFor();
    });
  },

  fakeClaude: async ({ app }, use) => {
    if (!fakeClaudeEnv().FUSED_RENDER_CLAUDE_BIN) {
      throw new Error('fake-claude is switched off (E2E_FAKE_CLAUDE=0): the server runs the real claude');
    }
    const keys: string[] = [];
    const folders: string[] = [];
    try {
      await use({
        script(folder, turns) {
          const k = key(folder);
          keys.push(k);
          folders.push(folder, realpathSync(folder));
          mkdirSync(FAKE_CLAUDE_DIR, { recursive: true });
          pruneStale();
          rmSync(join(FAKE_CLAUDE_DIR, `${k}.state.json`), { force: true });
          rmSync(join(FAKE_CLAUDE_DIR, `${k}.log.jsonl`), { force: true });
          rmSync(join(FAKE_CLAUDE_DIR, `${k}.stop`), { force: true });
          for (const name of readdirSync(FAKE_CLAUDE_DIR)) {
            if (name.startsWith(`${k}.release-`)) rmSync(join(FAKE_CLAUDE_DIR, name), { force: true });
          }
          writeFileSync(join(FAKE_CLAUDE_DIR, `${k}.json`), JSON.stringify({ turns }));
        },
        release(folder, name) {
          writeFileSync(join(FAKE_CLAUDE_DIR, `${key(folder)}.release-${name}`), '');
        },
        log(folder) {
          const path = join(FAKE_CLAUDE_DIR, `${key(folder)}.log.jsonl`);
          if (!existsSync(path)) return [];
          return readFileSync(path, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line) as FakeLogRow);
        },
      });
    } finally {
      // A comeback the test booked must not fire into a later test's folder list.
      await dropSchedule(app.baseUrl, folders);
      // A turn still open (a question nobody answered, a `wait`) ends first.
      for (const k of keys) writeFileSync(join(FAKE_CLAUDE_DIR, `${k}.stop`), '');
      await dropTasks(app.baseUrl, folders);
      for (const k of keys) {
        for (const ext of ['json', 'state.json', 'log.jsonl', 'stop']) {
          rmSync(join(FAKE_CLAUDE_DIR, `${k}.${ext}`), { force: true });
        }
        for (const name of readdirSync(FAKE_CLAUDE_DIR)) {
          if (name.startsWith(`${k}.release-`)) rmSync(join(FAKE_CLAUDE_DIR, name), { force: true });
        }
      }
    }
  },
});
