// Scenario tests for the fused-render shell. README.md explains the setup;
// .claude/skills/e2e/SKILL.md explains how to write a test.
//
// Two different Claudes are involved, and they must not be confused:
//
//   1. The TEST agent drives the browser for `agent.act` / `agent.assert`.
//      Locally it is Claude Code (Sonnet, xhigh effort) through ACP, on your own
//      Claude login. In CI it is DeepSeek V4.1 Flash on OpenRouter. Recorded
//      `agent.act` steps live in .e2e/cache/ and replay with no model at all.
//
//   2. The APP's own task agent: the `claude` CLI that fused-render spawns
//      when a task runs. The server under test gets its own CLAUDE_CONFIG_DIR
//      whose settings.json defaults every new task to Haiku at Low effort, so
//      the tests that really run a task cost as little as possible. It is
//      authenticated only by ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN
//      (`claude setup-token`), from e2e/.env.local or the environment; with
//      neither, those tests skip.
//
// This file is imported again by every worker and every `e2e mcp` session, so
// it has no side effects at the top level: the server's state directory is
// made inside `command.env`, which e2e calls once per run (and once per MCP
// session).
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { claudeCode } from '@e2e-dev/acp';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { appClaudeAuthEnv, fakeClaudeEnv, localEnv } from './app-env.ts';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const venvPython = join(repoRoot, '.venv', 'bin', 'python');
const python = process.env.E2E_PYTHON ?? (existsSync(venvPython) ? venvPython : 'python3');

const STATE_PREFIX = 'fused-render-e2e-';

/** Each run leaves ~30 MB behind; drop this suite's dirs older than a day. */
function pruneOldState(): void {
  const cutoff = Date.now() - 24 * 3600 * 1000;
  for (const name of readdirSync(tmpdir())) {
    if (!name.startsWith(STATE_PREFIX)) continue;
    const dir = join(tmpdir(), name);
    try {
      if (statSync(dir).mtimeMs < cutoff) rmSync(dir, { recursive: true, force: true });
    } catch {
      // Gone already, or another run's: not ours to fight over.
    }
  }
}

/** A fresh, empty fused-render home for one run of the server. */
function serverState(): Record<string, string> {
  pruneOldState();
  const root = mkdtempSync(join(tmpdir(), STATE_PREFIX));
  const dirs = {
    FUSED_RENDER_HOME: join(root, 'home'),
    FUSED_RENDER_DIR: join(root, 'ws'),
    FUSED_RENDER_CANVASES_DIR: join(root, 'ws', 'canvas'),
    CLAUDE_CONFIG_DIR: join(root, 'claude'),
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  // The app reads these as the composer defaults (claude_agent/agent.py
  // _global_defaults) and passes them to `claude --model/--effort`.
  writeFileSync(
    join(dirs.CLAUDE_CONFIG_DIR, 'settings.json'),
    JSON.stringify({ model: 'haiku', effortLevel: 'low' }),
  );
  return dirs;
}

const app = {
  url: 'http://127.0.0.1:0',
  readyUrl: 'http://127.0.0.1:{port}/api/health',
  command: {
    executable: python,
    args: ['-m', 'fused_render.cli', 'serve', '--port', '{port}', '--no-browser'],
    cwd: repoRoot,
    // Auth for the app's own `claude` (see 2. above) and its scripted
    // stand-in (fake-claude/claude) come from app-env.ts.
    // The child gets only PATH, HOME, temp vars and this: nothing else leaks in.
    env: () => ({ ...serverState(), ...appClaudeAuthEnv(), ...fakeClaudeEnv() }),
    log: '.e2e/logs/app.log',
    startupTimeout: 120_000,
  },
};

// CI's test agent, also available locally with E2E_AGENT=deepseek (to check a
// goal the way CI will run it). OPENROUTER_API_KEY: env or e2e/.env.local.
const deepseek = !!process.env.CI || process.env.E2E_AGENT === 'deepseek';
const openrouter = createOpenRouter({ apiKey: localEnv('OPENROUTER_API_KEY') });

export default {
  targets: [
    {
      name: 'chromium',
      engine: web({
        browser: 'chromium',
        viewport: { width: 1440, height: 900 },
        // Task rows print dates; pin them so recordings match on any machine.
        locale: 'en-US',
        timezoneId: 'UTC',
      }),
      app,
    },
  ],
  // One server for the whole run, so tests share it: one at a time.
  workers: 1,
  timeout: 180_000,
  agents: {
    default: deepseek
      ? {
          model: openrouter('deepseek/deepseek-v4.1-flash'),
          providerOptions: { openrouter: { reasoning: { effort: 'high' } } },
        }
      : { executor: claudeCode({ model: 'sonnet', env: { CLAUDE_CODE_EFFORT_LEVEL: 'xhigh' } }) },
  },
} satisfies E2EConfig;
