// Turns local paths in a Claude reply (inline `code` and bare prose) into click
// targets for the preview overlay. Runs once per FINAL markdown render, beside
// `enhanceCodeBlocks`; never on the streaming path.
//
// An ABSOLUTE path (`/x/y`, or `~/x/y` once the home is known, at least two
// segments) is linked at once, synchronously, whether or not the file exists
// yet: a path to a file written moments later in the same turn would otherwise
// stay plain text forever. A background stat then UNLINKS it again if it turns
// out to be a directory (a folder is never a preview target); a missing path
// stays linked (the preview shows its not-found state).
//
// A relative inline-code guess (`pathCandidate`: `ui/Foo.tsx`, `foo.bar`) is
// only a candidate: it is marked once a stat says the path resolved against the
// cwd exists AS A FILE, so such words in prose stay plain text. Fenced code
// (inside `pre`) is never touched.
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
  classList: { add(cls: string): void; remove(cls: string): void };
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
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
  parentNode: ProseParent | null;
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
  /** The absolute local path (not set for an S3 hit). */
  abs?: string;
}

/** What a stat says: a file, a directory, or nothing (missing / unreadable). */
export type PathKind = "file" | "dir" | "missing";

const NEG_TTL_MS = 10_000;
const seen = new Map<string, { at: number; kind: Promise<PathKind> }>();

/** Stat → what the path is, shared across messages so a re-render (or a path
 *  repeated down the transcript) costs one request. A miss is retried after a
 *  few seconds: the file may be written later in the same turn. */
export function statKind(path: string): Promise<PathKind> {
  const hit = seen.get(path);
  const now = Date.now();
  if (hit) {
    // Positives are kept; negatives expire.
    return hit.kind.then((kind) => {
      if (kind !== "missing" || now - hit.at < NEG_TTL_MS) return kind;
      seen.delete(path);
      return statKind(path);
    });
  }
  const kind = statPath(path).then(
    (r): PathKind => (r.is_dir ? "dir" : "file"),
    (): PathKind => "missing",
  );
  seen.set(path, { at: now, kind });
  return kind;
}

function remoteAttrs(hit: RemoteLinkHit): Record<string, string> {
  return hit.isDir ? { [REMOTE_LINK_ATTR]: hit.url, [REMOTE_LINK_DIR_ATTR]: "1" } : { [REMOTE_LINK_ATTR]: hit.url };
}

function unmarkTarget(el: LinkTarget): void {
  el.classList.remove(PATH_LINK_CLASS);
  for (const a of ["role", "tabindex", "data-path"]) el.removeAttribute(a);
}

/** An absolute path (`/x/y`, `~/x/y`) with at least two segments: linked at once. */
function isEagerPath(p: string): boolean {
  const body = p.startsWith("/") ? p.slice(1) : p.startsWith("~/") ? p.slice(2) : null;
  return body !== null && body.includes("/");
}

/** Wrap each hit in a link span, per text node, last match first so earlier
 *  offsets stay valid. A local path inside a longer S3 match (or the reverse)
 *  is dropped: the earlier, longer one wins. Returns the spans made. */
function wrapProse(hits: ProseHit[]): { hit: ProseHit; span: ProseSpan; mid: ProseText }[] {
  const out: { hit: ProseHit; span: ProseSpan; mid: ProseText }[] = [];
  const byNode = new Map<ProseText, ProseHit[]>();
  for (const h of hits) byNode.set(h.node, [...(byNode.get(h.node) ?? []), h]);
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
      out.push({ hit: h, span, mid });
    }
  }
  return out;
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
    stat?: (path: string) => Promise<PathKind>;
    /** False: local paths are left alone (no opener for them here). */
    local?: boolean;
    /** The S3 existence check; false skips S3 addresses. */
    remote?: RemoteCheck | false;
    /** False once the node tree this ran against has been replaced. */
    live?: () => boolean;
  } = {},
): Promise<number> {
  const stat = opts.stat ?? statKind;
  const local = opts.local !== false;
  const remote = opts.remote === false ? null : (opts.remote ?? remoteLinkHit);
  // Relative inline-code guesses, marked only once a stat says "file".
  const byPath = new Map<string, LinkTarget[]>();
  // Absolute paths, linked at once: inline code, and prose matches.
  const eagerCodes = new Map<string, LinkTarget[]>();
  const proseByPath = new Map<string, ProseHit[]>();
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
    const target = isEagerPath(cand.path) ? eagerCodes : byPath;
    const list = target.get(abs);
    if (list) list.push(el);
    else if (admitted.has(abs) || admitted.size < PATH_LINK_MAX) {
      target.set(abs, [el]);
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
        const hit: ProseHit = { node, start: m.start, end: m.end, attrs: { "data-path": abs }, abs };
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
  // A relative guess that resolves to an absolute path also written absolutely
  // is linked at once like it: one mark, one stat.
  for (const [abs, els] of byPath) {
    const eager = eagerCodes.get(abs);
    if (!eager) continue;
    eager.push(...els);
    byPath.delete(abs);
  }
  // Marks made before any await, each with the way back out if a stat says the
  // path is a directory.
  const undo = new Map<string, (() => void)[]>();
  const onUndo = (abs: string, fn: () => void) => undo.set(abs, [...(undo.get(abs) ?? []), fn]);
  for (const [abs, els] of eagerCodes) {
    for (const el of els) {
      markTarget(el, { "data-path": abs });
      marked += 1;
      onUndo(abs, () => unmarkTarget(el));
    }
  }
  // Prose: a node that also holds an S3 match is wrapped after the S3 checks
  // (both address it by offset); every other node is wrapped now.
  const remoteNodes = new Set(remoteProse.map((g) => g.node));
  const proseHits = Array.from(proseByPath.values()).flat();
  for (const w of wrapProse(proseHits.filter((h) => !remoteNodes.has(h.node)))) {
    marked += 1;
    onUndo(w.hit.abs!, () => w.span.parentNode?.replaceChild(w.mid, w.span));
  }
  const deferredProse = proseHits.filter((h) => remoteNodes.has(h.node));
  const confirmed: ProseHit[] = [];
  const dirs = new Set<string>();
  const unique = new Set([...byPath.keys(), ...undo.keys(), ...deferredProse.map((h) => h.abs!)]);
  const remoteUrls = new Set([
    ...remoteCodes.keys(),
    ...remoteAnchors.flatMap((a) => a.urls),
    ...remoteProse.flatMap((g) => g.candidates.map((c) => c.url)),
  ]);
  const remoteHits = new Map<string, RemoteLinkHit>();
  await Promise.all([
    ...Array.from(unique, async (abs) => {
      const kind = await stat(abs);
      if (opts.live && !opts.live()) return;
      if (kind === "dir") {
        dirs.add(abs);
        for (const fn of undo.get(abs) ?? []) {
          fn();
          marked -= 1;
        }
        return;
      }
      // Eager paths are already linked, found or not; only a guess needs the file.
      if (kind !== "file" || undo.has(abs)) return;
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
  for (const h of deferredProse) if (!dirs.has(h.abs!)) confirmed.push(h);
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
    // Longest confirmed candidate; an `assumed` hit (no index to confirm it)
    // only as the first word (the last, shortest candidate), so a guess never
    // runs into the words after the address.
    const shortest = g.candidates[g.candidates.length - 1];
    const best = g.candidates.find((c) => {
      const h = remoteHits.get(c.url);
      return !!h && (!h.assumed || c === shortest);
    });
    if (best) confirmed.push({ node: g.node, start: g.start, end: best.end, attrs: remoteAttrs(remoteHits.get(best.url)!) });
  }
  marked += wrapProse(confirmed).length;
  return marked;
}
