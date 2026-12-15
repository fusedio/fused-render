// `s3://` addresses in chat text as links to the explorer — the remote half
// of the Claude chat's path links (apps/claude/ui/linkifyPaths.ts), shared
// with the bots thread.
//
// Same rule as a local path: a guess is only a CANDIDATE, and becomes a link
// once the signed-in account's local bucket indexes say it exists
// (`POST /api/remote/exists`, answered from the stores on disk — no S3 read,
// no Fused call). Under an index, anything it does not hold stays plain
// text. A file address NO index covers is `assumed` to exist (it opens while
// signed in, and says so if it does not), and in prose only its first word is
// linked: with nothing to confirm, a longer guess would swallow the sentence.
//
// An S3 key may hold spaces and punctuation, so prose gives several
// candidates per address — the first word, then up to `REMOTE_KEY_EXTRA_WORDS`
// more, each without its trailing sentence punctuation — and the caller links
// the LONGEST one the index confirms. Nothing is ever cut anywhere else.
import { remoteExists, REMOTE_EXISTS_MAX, canonicalRemoteUrl, type RemoteExistsAnswer } from "./remote";
import { navigate, viewUrlForFsPath } from "./router";
import { openInNewTab } from "./workspace-bridge";

/** The attribute a confirmed link carries: the address it opens. */
export const REMOTE_LINK_ATTR = "data-s3";
/** Present (= "1") when that address is a folder. */
export const REMOTE_LINK_DIR_ATTR = "data-s3-dir";

/** Words after an address's first one that may still be part of its key. */
export const REMOTE_KEY_EXTRA_WORDS = 3;

// `s3://` + the longest bucket name + "/" + the longest key S3 allows.
const ADDR_MAX = 5 + 63 + 1 + 1024;

/** A whole inline-code span that is an S3 address, canonicalised, or null.
 *  The span is taken exactly: no punctuation trimming, no partial match. */
export function remoteCodeCandidate(text: string): string | null {
  const t = text.trim();
  if (t.length > ADDR_MAX || !/^s3:\/\//i.test(t)) return null;
  return canonicalRemoteUrl(t);
}

export interface RemoteCandidate {
  /** End offset in the scanned string (exclusive). */
  end: number;
  url: string;
}

export interface RemoteProseMatch {
  start: number;
  /** Longest first. */
  candidates: RemoteCandidate[];
  /** The address's first word runs to the end of the string: the next node
   *  may carry the rest of it (markup inside an address). */
  touchesEnd: boolean;
}

const TRAIL_PUNCT = /[.,;:!?'"”’>]/;
const CLOSERS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

const count = (s: string, c: string) => s.split(c).length - 1;

/** Sentence punctuation off the end; a closing bracket only when it has no
 *  partner inside (`s3://b/f (1).csv` keeps its `)`, `(s3://b/f)` loses it). */
export function trimRemoteTrail(s: string): string {
  for (;;) {
    const c = s.slice(-1);
    if (!c) return s;
    if (TRAIL_PUNCT.test(c) || (CLOSERS[c] && count(s, c) > count(s, CLOSERS[c]))) s = s.slice(0, -1);
    else return s;
  }
}

/** `s3://` addresses in a prose string. A match starts at the string start or
 *  after whitespace or an opening bracket/quote (so a `s3://` inside some
 *  other word never starts one), stays on its line, and stops extending at a
 *  word that starts another address. */
export function remoteProseMatches(text: string): RemoteProseMatch[] {
  const out: RemoteProseMatch[] = [];
  const re = /(^|[\s([{"'“‘<])s3:\/\//gi;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const start = m.index + m[1]!.length;
    const nl = text.indexOf("\n", start);
    const lineEnd = nl < 0 ? text.length : nl;
    const line = text.slice(start, Math.min(lineEnd, start + ADDR_MAX));
    const ends: number[] = [];
    const words = /\S+/g;
    for (let w = words.exec(line); w && ends.length <= REMOTE_KEY_EXTRA_WORDS; w = words.exec(line)) {
      if (ends.length && /s3:\/\//i.test(w[0])) break;
      ends.push(w.index + w[0].length);
    }
    const seen = new Set<string>();
    const candidates: RemoteCandidate[] = [];
    for (const e of ends) {
      const t = trimRemoteTrail(line.slice(0, e));
      const url = t.length > 5 ? canonicalRemoteUrl(t) : null;
      if (!url || seen.has(url)) continue;
      seen.add(url);
      candidates.push({ end: start + t.length, url });
    }
    if (candidates.length) {
      out.push({ start, candidates: candidates.reverse(), touchesEnd: start + (ends[0] ?? 0) === text.length });
    }
    // Resume after this address's first word: an address may not start inside another.
    re.lastIndex = Math.max(re.lastIndex, start + (ends[0] ?? 5));
  }
  return out;
}

/** What a confirmed address opens: `url` ends in "/" for a folder. */
export interface RemoteLinkHit {
  url: string;
  isDir: boolean;
  /** Not confirmed by an index (see the head comment). */
  assumed?: boolean;
}

export type RemoteCheck = (url: string) => Promise<RemoteLinkHit | null>;

/** A batched, cached existence check. Every address asked for in the same
 *  tick goes out in ONE request (chunked to the server's cap), so a
 *  transcript mounting fifty messages costs one round trip. Positives are
 *  kept; a miss expires after `negTtlMs` (the index may sync it in). Any
 *  failure reads as "does not exist". */
export function remoteChecker(
  fetcher: (urls: string[]) => Promise<Record<string, RemoteExistsAnswer>>,
  opts: { negTtlMs?: number; chunk?: number; now?: () => number } = {},
): RemoteCheck {
  const negTtl = opts.negTtlMs ?? 30_000;
  const chunk = Math.max(1, Math.min(opts.chunk ?? 100, REMOTE_EXISTS_MAX));
  const now = opts.now ?? Date.now;
  const seen = new Map<string, { at: number; hit: Promise<RemoteLinkHit | null> }>();
  let pending: Map<string, Array<(h: RemoteLinkHit | null) => void>> | null = null;

  const flush = () => {
    const batch = pending;
    pending = null;
    if (!batch) return;
    const urls = Array.from(batch.keys());
    for (let i = 0; i < urls.length; i += chunk) {
      const part = urls.slice(i, i + chunk);
      void fetcher(part)
        .catch(() => ({}) as Record<string, RemoteExistsAnswer>)
        .then((results) => {
          for (const u of part) {
            const r = results?.[u];
            const hit: RemoteLinkHit | null =
              r && r.exists
                ? {
                    url: r.is_dir && !u.endsWith("/") ? u + "/" : u,
                    isDir: !!r.is_dir,
                    ...(r.assumed ? { assumed: true } : {}),
                  }
                : null;
            for (const done of batch.get(u) ?? []) done(hit);
          }
        });
    }
  };

  const ask = (url: string) =>
    new Promise<RemoteLinkHit | null>((resolve) => {
      if (!pending) {
        pending = new Map();
        setTimeout(flush, 0);
      }
      const list = pending.get(url);
      if (list) list.push(resolve);
      else pending.set(url, [resolve]);
    });

  const check: RemoteCheck = (url) => {
    const hit = seen.get(url);
    const t = now();
    if (hit) {
      return hit.hit.then((h) => {
        if (h || t - hit.at < negTtl) return h;
        if (seen.get(url) === hit) seen.delete(url);
        return check(url);
      });
    }
    const p = ask(url);
    seen.set(url, { at: t, hit: p });
    return p;
  };
  return check;
}

/** The app-wide check, shared by every chat surface. */
export const remoteLinkHit: RemoteCheck = remoteChecker((urls) => remoteExists(urls).then((r) => r.results ?? {}));

/** The explorer page an address opens at, as an href (always the full view). */
export function remoteLinkHref(url: string): string {
  return viewUrlForFsPath(url);
}

/** A click (or Enter) on a confirmed S3 link: the explorer on that address.
 *  A plain activation is an in-app hop (`navigate`, so a workspace applies
 *  its open rules: from the side panel it opens on the left); `newTab` (a
 *  Cmd/Ctrl/Shift or middle click) opens a browser tab instead. False when
 *  `target` is not inside such a link. */
export function activateRemoteLink(target: EventTarget | null, newTab = false): boolean {
  const el = (target as Element | null)?.closest?.(`[${REMOTE_LINK_ATTR}]`);
  const url = el?.getAttribute(REMOTE_LINK_ATTR);
  if (!url) return false;
  const isDir = el!.hasAttribute(REMOTE_LINK_DIR_ATTR);
  if (newTab) {
    // A tab of the host in a workspace (§56 WS-51).
    if (typeof window !== "undefined" && !openInNewTab(remoteLinkHref(url))) {
      window.open(remoteLinkHref(url), "_blank", "noopener");
    }
  } else {
    navigate(url, { isDir });
  }
  return true;
}
