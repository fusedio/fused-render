// Turns inline `code` that names a real file into a click target for the
// preview overlay. Runs once per FINAL markdown render, beside
// `enhanceCodeBlocks`; never on the streaming path.
//
// A guess (`pathCandidate`) is only a candidate: it is marked once a stat says
// the resolved path exists AS A FILE, so `foo.bar` or `a/b` in prose stays
// plain text. Fenced code (inside `pre`) is never touched.
//
// The same pass marks `s3://` addresses (inline code, bare in prose, and a
// markdown link whose href is one) that the local bucket indexes hold — same
// class, same role, `data-s3` instead of `data-path`; a click opens the
// explorer on it (platform/lib/remote-links.ts). The bots thread runs this
// pass with `local: false` for those alone.
import { statPath } from "@platform/lib/api";
import {
  REMOTE_LINK_ATTR,
  REMOTE_LINK_DIR_ATTR,
  remoteCodeCandidate,
  remoteLinkHit,
  remoteLinkHref,
  remoteProseMatches,
  type RemoteCandidate,
  type RemoteCheck,
  type RemoteLinkHit,
} from "@platform/lib/remote-links";

import { pathCandidate, prosePathMatches, resolveAgainst } from "../protocol/filePaths";

export const PATH_LINK_CLASS = "c-path-link";
export const PATH_LINK_MAX = 30;
/** Distinct S3 addresses one render may check (each may cost a few candidates). */
export const REMOTE_LINK_MAX = 30;

/** Linkify only a final, linked render, and only where an opener exists. */
export function linkifyEnabled(o: { links: boolean; enhance: boolean; hasOpener: boolean }): boolean {
  return o.links && o.enhance && o.hasOpener;
}

export interface LinkTarget {
  textContent: string | null;
  closest(selector: string): unknown;
  classList: { add(cls: string): void };
  setAttribute(name: string, value: string): void;
  /** Read only for `a[href]` (a markdown link to an S3 address). */
  getAttribute?(name: string): string | null;
}
/** The slice of a DOM node the prose pass touches (a real Text node fits). */
export interface ProseParent {
  tagName?: string;
  classList?: { contains(cls: string): boolean };
  parentNode: ProseParent | null;
  replaceChild(next: unknown, old: unknown): unknown;
  ownerDocument?: { createElement(tag: string): ProseSpan };
}
export interface ProseSpan {
  className: string;
  setAttribute(name: string, value: string): void;
  appendChild(child: unknown): unknown;
}
export interface ProseText {
  data: string;
  parentNode: ProseParent | null;
  /** What follows this text in its parent: an inline element glued to an
   *  address's end may hold the rest of it. */
  nextSibling?: { nodeType?: number; tagName?: string } | null;
  splitText(offset: number): ProseText;
}
export interface LinkRoot {
  querySelectorAll(selector: string): ArrayLike<LinkTarget>;
  /** Text nodes for the prose pass; defaults to a TreeWalker over a real DOM node. */
  textNodes?(): ProseText[];
  ownerDocument?: { createTreeWalker(root: unknown, what: number): { nextNode(): unknown } };
}

const PROSE_SKIP_TAGS = new Set(["PRE", "CODE", "A", "BUTTON"]);

function proseTexts(root: LinkRoot): ProseText[] {
  if (root.textNodes) return root.textNodes();
  const doc = root.ownerDocument;
  if (!doc) return [];
  const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
  const out: ProseText[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) out.push(n as ProseText);
  return out;
}

/** Inside fenced/inline code, a link, or an already-marked path: leave alone. */
function proseBlocked(node: ProseText): boolean {
  for (let p = node.parentNode; p; p = p.parentNode) {
    if (p.tagName && PROSE_SKIP_TAGS.has(p.tagName.toUpperCase())) return true;
    if (p.classList?.contains(PATH_LINK_CLASS)) return true;
  }
  return false;
}

/** An element (not a line break) right after the text: `s3://b/` + `<em>…`. */
function gluedAfter(node: ProseText): boolean {
  const next = node.nextSibling;
  return !!next && next.nodeType === 1 && (next.tagName ?? "").toUpperCase() !== "BR";
}

interface ProseHit {
  node: ProseText;
  start: number;
  end: number;
  attrs: Record<string, string>;
}

const NEG_TTL_MS = 10_000;
const seen = new Map<string, { at: number; ok: Promise<boolean> }>();

/** Stat → "exists and is a file", shared across messages so a re-render (or a
 *  path repeated down the transcript) costs one request. A miss is retried
 *  after a few seconds: the file may be written later in the same turn. */
export function statIsFile(path: string): Promise<boolean> {
  const hit = seen.get(path);
  const now = Date.now();
  if (hit) {
    // Positives are kept; negatives expire.
    return hit.ok.then((ok) => {
      if (ok || now - hit.at < NEG_TTL_MS) return ok;
      seen.delete(path);
      return statIsFile(path);
    });
  }
  const ok = statPath(path).then(
    (r) => !r.is_dir,
    () => false,
  );
  seen.set(path, { at: now, ok });
  return ok;
}

function remoteAttrs(hit: RemoteLinkHit): Record<string, string> {
  return hit.isDir ? { [REMOTE_LINK_ATTR]: hit.url, [REMOTE_LINK_DIR_ATTR]: "1" } : { [REMOTE_LINK_ATTR]: hit.url };
}

function markTarget(el: LinkTarget, attrs: Record<string, string>): void {
  el.classList.add(PATH_LINK_CLASS);
  el.setAttribute("role", "button");
  el.setAttribute("tabindex", "0");
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
}

export async function linkifyPaths(
  root: LinkRoot,
  opts: {
    cwd?: string | null;
    /** The user's home folder, for `~/x`. Unknown: such a path is not linked. */
    home?: string | null;
    stat?: (path: string) => Promise<boolean>;
    /** False: local paths are left alone (no opener for them here). */
    local?: boolean;
    /** The S3 existence check; false skips S3 addresses. */
    remote?: RemoteCheck | false;
    /** False once the node tree this ran against has been replaced. */
    live?: () => boolean;
  } = {},
): Promise<number> {
  const stat = opts.stat ?? statIsFile;
  const local = opts.local !== false;
  const remote = opts.remote === false ? null : (opts.remote ?? remoteLinkHit);
  const byPath = new Map<string, LinkTarget[]>();
  const proseByPath = new Map<string, Omit<ProseHit, "attrs">[]>();
  // Distinct admitted paths (code + prose), so one in both counts once toward the cap.
  const admitted = new Set<string>();
  // S3: inline code and markdown links by address; prose matches with their
  // candidates (longest first); the cap counts distinct addresses.
  const remoteCodes = new Map<string, LinkTarget[]>();
  const remoteProse: { node: ProseText; start: number; candidates: RemoteCandidate[] }[] = [];
  const remoteAdmitted = new Set<string>();
  const admitRemote = (key: string) => {
    if (remoteAdmitted.has(key)) return true;
    if (remoteAdmitted.size >= REMOTE_LINK_MAX) return false;
    remoteAdmitted.add(key);
    return true;
  };
  for (const el of Array.from(root.querySelectorAll("code"))) {
    if (el.closest("pre")) continue;
    const text = el.textContent ?? "";
    if (remote) {
      const url = el.closest("a") ? null : remoteCodeCandidate(text);
      if (url) {
        if (admitRemote(url)) remoteCodes.set(url, [...(remoteCodes.get(url) ?? []), el]);
        continue;
      }
    }
    if (!local) continue;
    const cand = pathCandidate(text);
    if (!cand) continue;
    if (cand.path.startsWith("~/") && !opts.home) continue;
    const abs = resolveAgainst(cand.path, opts.cwd, opts.home);
    const list = byPath.get(abs);
    if (list) list.push(el);
    else if (byPath.size < PATH_LINK_MAX) {
      byPath.set(abs, [el]);
      admitted.add(abs);
    }
  }
  // A markdown link whose href is an S3 address (`[x](s3://…)`, `<s3://…>`):
  // the href as written, then percent-decoded (a model may spell a space
  // `%20`); the first the index confirms wins. Relies on the sanitizer
  // keeping an `s3:` href, which DOMPurify's default allow-list does.
  const remoteAnchors: { el: LinkTarget; urls: string[] }[] = [];
  if (remote) {
    for (const el of Array.from(root.querySelectorAll("a[href]"))) {
      const href = el.getAttribute?.("href") ?? "";
      if (!/^s3:\/\//i.test(href)) continue;
      let decoded = href;
      try {
        decoded = decodeURIComponent(href);
      } catch {
        /* not percent-encoded text: the href as written */
      }
      const urls = Array.from(
        new Set([remoteCodeCandidate(href), remoteCodeCandidate(decoded)].filter((u): u is string => !!u)),
      );
      if (urls.length && admitRemote(urls[0]!)) remoteAnchors.push({ el, urls });
    }
  }
  for (const node of proseTexts(root)) {
    if (node.data.length < 3 || proseBlocked(node)) continue;
    if (local) {
      for (const m of prosePathMatches(node.data)) {
        if (m.path.startsWith("~/") && !opts.home) continue;
        const abs = resolveAgainst(m.path, opts.cwd, opts.home);
        const hit = { node, start: m.start, end: m.end, abs };
        const list = proseByPath.get(abs);
        if (list) list.push(hit);
        else if (admitted.has(abs) || admitted.size < PATH_LINK_MAX) {
          proseByPath.set(abs, [hit]);
          admitted.add(abs);
        }
      }
    }
    if (remote && /s3:\/\//i.test(node.data)) {
      for (const m of remoteProseMatches(node.data)) {
        // The address may go on inside the next element: its visible start
        // (often just the bucket) is not the address, so leave it all alone.
        if (m.touchesEnd && gluedAfter(node)) continue;
        if (!admitRemote(m.candidates[m.candidates.length - 1]!.url)) continue;
        remoteProse.push({ node, start: m.start, candidates: m.candidates });
      }
    }
  }
  let marked = 0;
  const confirmed: ProseHit[] = [];
  const unique = new Set([...byPath.keys(), ...proseByPath.keys()]);
  const remoteUrls = new Set([
    ...remoteCodes.keys(),
    ...remoteAnchors.flatMap((a) => a.urls),
    ...remoteProse.flatMap((g) => g.candidates.map((c) => c.url)),
  ]);
  const remoteHits = new Map<string, RemoteLinkHit>();
  await Promise.all([
    ...Array.from(unique, async (abs) => {
      if (!(await stat(abs))) return;
      if (opts.live && !opts.live()) return;
      for (const h of proseByPath.get(abs) ?? []) confirmed.push({ ...h, attrs: { "data-path": abs } });
      for (const el of byPath.get(abs) ?? []) {
        markTarget(el, { "data-path": abs });
        marked += 1;
      }
    }),
    ...Array.from(remoteUrls, async (url) => {
      const hit = await remote!(url);
      if (hit) remoteHits.set(url, hit);
    }),
  ]);
  if (opts.live && !opts.live()) return marked;
  for (const [url, els] of remoteCodes) {
    const hit = remoteHits.get(url);
    if (!hit) continue;
    for (const el of els) {
      markTarget(el, remoteAttrs(hit));
      marked += 1;
    }
  }
  for (const { el, urls } of remoteAnchors) {
    const hit = urls.map((u) => remoteHits.get(u)).find(Boolean);
    if (!hit) continue;
    // Stays a link (its own look), now to the explorer.
    el.setAttribute("href", remoteLinkHref(hit.url));
    for (const [k, v] of Object.entries(remoteAttrs(hit))) el.setAttribute(k, v);
    marked += 1;
  }
  for (const g of remoteProse) {
    const best = g.candidates.find((c) => remoteHits.has(c.url));
    if (best) confirmed.push({ node: g.node, start: g.start, end: best.end, attrs: remoteAttrs(remoteHits.get(best.url)!) });
  }
  // Wrap per text node, last match first, so earlier offsets stay valid. A
  // local path inside a longer S3 match (or the reverse) is dropped: the
  // earlier, longer one wins.
  const byNode = new Map<ProseText, ProseHit[]>();
  for (const h of confirmed) byNode.set(h.node, [...(byNode.get(h.node) ?? []), h]);
  for (const [node, all] of byNode) {
    const kept: ProseHit[] = [];
    for (const h of all.sort((a, b) => a.start - b.start || b.end - a.end)) {
      if (!kept.length || h.start >= kept[kept.length - 1]!.end) kept.push(h);
    }
    for (const h of kept.reverse()) {
      const parent = node.parentNode;
      const doc = parent?.ownerDocument;
      if (!parent || !doc || h.end > node.data.length) continue;
      const mid = node.splitText(h.start);
      mid.splitText(h.end - h.start);
      const span = doc.createElement("span");
      span.className = PATH_LINK_CLASS;
      span.setAttribute("role", "button");
      span.setAttribute("tabindex", "0");
      for (const [k, v] of Object.entries(h.attrs)) span.setAttribute(k, v);
      parent.replaceChild(span, mid);
      span.appendChild(mid);
      marked += 1;
    }
  }
  return marked;
}
