// Auth for the APP's own `claude` (see e2e.config.ts): e2e/.env.local first,
// then the environment (CI secrets). Read here and handed to the server's
// command.env only. It is never put on process.env, so the local test agent
// (Claude Code on Sonnet) keeps running on your own login and is not billed
// to an API key you dropped in .env.local.
import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

const file = new URL('.env.local', import.meta.url);

/** One variable from e2e/.env.local, else the environment. */
export function localEnv(name: string): string | undefined {
  const local = existsSync(file) ? parseEnv(readFileSync(file, 'utf8')) : {};
  return local[name] ?? process.env[name];
}

export function appClaudeAuthEnv(): Record<string, string> {
  const local = existsSync(file) ? parseEnv(readFileSync(file, 'utf8')) : {};
  const out: Record<string, string> = {};
  for (const name of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']) {
    const value = local[name] ?? process.env[name];
    if (value) out[name] = value;
  }
  return out;
}
