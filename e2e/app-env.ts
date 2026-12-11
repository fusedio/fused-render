// Auth for the APP's own `claude` (see e2e.config.ts): e2e/.env.local first,
// then the environment (CI secrets), then, locally, your own Claude Code
// login (ownLoginToken below). Read here and handed to the server's
// command.env only. It is never put on process.env, so the local test agent
// (Claude Code on Sonnet) keeps running on your own login and is not billed
// to an API key you dropped in .env.local.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  if (Object.keys(out).length === 0 && !process.env.CI) {
    const token = ownLoginToken();
    if (token) out.CLAUDE_CODE_OAUTH_TOKEN = token;
  }
  return out;
}

/** Claude Code's credentials file: under $CLAUDE_CONFIG_DIR when set, else ~/.claude. */
const credentialsFile = () => join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), '.credentials.json');

/** The raw login entry: the macOS Keychain, else the credentials file. Throws when neither has one. */
function readOwnLogin(): string {
  if (process.platform === 'darwin') {
    try {
      return execFileSync('security', ['find-generic-password', '-a', userInfo().username, '-s', 'Claude Code-credentials', '-w'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5_000,
      });
    } catch {
      // No Keychain entry: try the file.
    }
  }
  return readFileSync(credentialsFile(), 'utf8');
}

// Per process, not per module instance: the runner imports this afresh for
// every test file, and the warning below should print once.
const memo = globalThis as { __e2eOwnLogin?: string | null };

/**
 * Locally, with no key or token configured: the access token of your own
 * Claude Code login, so whoever writes these tests needs nothing beyond the
 * `claude` they already use. It lasts a few hours and `claude` refreshes it
 * whenever it runs. The server reads it once at start and a run can be long,
 * so one within the hour of expiry is not used. Without a usable one the
 * `claude` tests skip, and the run says why.
 */
function ownLoginToken(): string | null {
  if (memo.__e2eOwnLogin !== undefined) return memo.__e2eOwnLogin;
  memo.__e2eOwnLogin = null;
  let why = 'no Claude Code login could be read (Keychain or credentials file)';
  try {
    const oauth = JSON.parse(readOwnLogin()).claudeAiOauth as { accessToken?: string; expiresAt?: number } | undefined;
    if (oauth?.accessToken && (oauth.expiresAt ?? 0) >= Date.now() + 60 * 60_000) {
      memo.__e2eOwnLogin = oauth.accessToken;
      return memo.__e2eOwnLogin;
    }
    if (oauth?.accessToken) why = 'your Claude Code login token expires within the hour; run `claude` once to refresh it';
  } catch {
    // Not signed in here, or an unreadable entry (never echoed: it may hold the token).
  }
  console.warn(`e2e: ${why}. The \`claude\` tests skip.`);
  return null;
}

/**
 * The scripted stand-in for the app's `claude` (fake-claude/claude): every
 * `claude` the server runs goes through it, and it execs the real one unless a
 * test scripted the folder the run is in (tests/chat-helpers.ts). The scripts
 * dir is shared by every run on this machine; each script is keyed by its
 * folder's path, which holds a random uuid. E2E_FAKE_CLAUDE=0 leaves it out
 * (the tests that script a chat then fail).
 */
export const FAKE_CLAUDE_BIN = fileURLToPath(new URL('fake-claude/claude', import.meta.url));
export const FAKE_CLAUDE_DIR = join(tmpdir(), 'fused-render-e2e-fake-claude');

export function fakeClaudeEnv(): Record<string, string> {
  if (process.env.E2E_FAKE_CLAUDE === '0') return {};
  return { FUSED_RENDER_CLAUDE_BIN: FAKE_CLAUDE_BIN, E2E_FAKE_CLAUDE_DIR: FAKE_CLAUDE_DIR };
}
