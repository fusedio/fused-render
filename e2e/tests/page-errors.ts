// The page-error net: a test fails when the app throws and nothing catches it
// (an uncaught error or an unhandled rejection) or React renders its crash
// (an error boundary caught a render throw, e.g. "Minified React error #185"),
// in the top document or any same-origin frame. fixtures.ts arms it for every
// test; E2E_ERROR_NET=0 turns it off.
//
// Errors go to sessionStorage, which same-origin frames share and which
// survives navigation and reload, so a tab iframe that was closed or a page
// that reloaded still reports. Cross-origin frames and other tabs are not read.
import type { Browser } from '@e2e-dev/web';

const KEY = '__e2e_page_errors';

/** Known noise, never a real bug. Each entry says why. */
const ALLOWED: RegExp[] = [
  // Timing-dependent and benign in browsers; the app's own clean-console gate judges it.
  /ResizeObserver loop/,
];

type PageError = { kind: string; message: string; page: string };

/** Starts recording; runs in every document the test opens from now on. */
export async function watchPageErrors(browser: Browser): Promise<void> {
  await browser.addInitScript(({ key, allowed }: { key: string; allowed: string[] }) => {
    const skip = allowed.map((src) => new RegExp(src));
    const push = (kind: string, message: string) => {
      // Dropped here, not only when read, so noise never fills the cap.
      if (skip.some((re) => re.test(message))) return;
      try {
        const list = JSON.parse(sessionStorage.getItem(key) ?? '[]') as unknown[];
        if (list.length >= 20) return;
        list.push({ kind, message: message.slice(0, 600), page: location.pathname });
        sessionStorage.setItem(key, JSON.stringify(list));
      } catch {
        // An opaque-origin frame has no storage: nothing to report into.
      }
    };
    const text = (v: unknown) => (v instanceof Error ? `${v.message}\n${v.stack ?? ''}` : String(v));
    // Recorded synchronously: a page timer would stall under browser.clock.
    window.addEventListener('error', (e) => {
      if (e.target !== window) return; // a resource that failed to load
      push('error', text(e.error ?? e.message));
    });
    window.addEventListener('unhandledrejection', (e) => {
      const reason = e.reason as { name?: string } | null;
      // A runPython the page aborted through its own signal rejects with an
      // AbortError, which runtime.js treats as benign (a superseded call never
      // settles at all).
      if (reason?.name === 'AbortError') return;
      push('unhandledrejection', text(e.reason));
    });
    // A boundary-caught render throw reaches only console.error in React 18's
    // production build; the app's boundaries log "<what> failed to render".
    const error = console.error;
    console.error = (...args: unknown[]) => {
      const line = args.map(text).join(' ');
      if (/Minified React error|Maximum update depth|failed to render/.test(line)) push('react', line);
      error.apply(console, args);
    };
  }, { key: KEY, allowed: ALLOWED.map((re) => re.source) });
}

/** What the active tab recorded, minus ALLOWED. Never throws. */
export async function readPageErrors(browser: Browser): Promise<PageError[]> {
  let raw: string | null = null;
  try {
    raw = await browser.evaluate((key: string) => {
      try {
        return sessionStorage.getItem(key);
      } catch {
        return null; // about:blank: the test never opened the app
      }
    }, KEY);
  } catch {
    return [];
  }
  const all = raw ? (JSON.parse(raw) as PageError[]) : [];
  return all.filter((e) => !ALLOWED.some((re) => re.test(e.message)));
}

/** Throws, listing every error, when the app recorded any. */
export async function failOnPageErrors(browser: Browser): Promise<void> {
  const errors = await readPageErrors(browser);
  if (errors.length === 0) return;
  const lines = errors.map((e) => `- ${e.kind} on ${e.page}: ${e.message}`);
  throw new Error(`the app raised ${errors.length} error(s) during the test:\n${lines.join('\n')}`);
}
