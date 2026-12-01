// Link icons for the chat's markdown: a file-type glyph before a link to a LOCAL
// file, the site's own favicon before an http(s) link. Pure string builders, so
// the marked `link` renderer (protocol/markdown.ts) can use them and tests need
// no DOM. The glyph art is lucide's icon nodes, inlined (the `glyphIconSvg`
// approach in platform/ui/IconPicker.tsx) so no icon component mounts per link.

type Node = [tag: string, attrs: Record<string, string>][];

const FILE_BODY: Node = [
  ["path", { d: "M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z" }],
  ["path", { d: "M14 2v5a1 1 0 0 0 1 1h5" }],
];

const ICONS = {
  Braces: [
    ["path", { d: "M8 3H7a2 2 0 0 0-2 2v5a2 2 0 0 1-2 2 2 2 0 0 1 2 2v5c0 1.1.9 2 2 2h1" }],
    ["path", { d: "M16 21h1a2 2 0 0 0 2-2v-5c0-1.1.9-2 2-2a2 2 0 0 1-2-2V5a2 2 0 0 0-2-2h-1" }],
  ],
  FileCode: [...FILE_BODY, ["path", { d: "M10 12.5 8 15l2 2.5" }], ["path", { d: "m14 12.5 2 2.5-2 2.5" }]],
  FileText: [
    ...FILE_BODY,
    ["path", { d: "M10 9H8" }],
    ["path", { d: "M16 13H8" }],
    ["path", { d: "M16 17H8" }],
  ],
  Image: [
    ["rect", { width: "18", height: "18", x: "3", y: "3", rx: "2", ry: "2" }],
    ["circle", { cx: "9", cy: "9", r: "2" }],
    ["path", { d: "m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" }],
  ],
  Sheet: [
    ["rect", { width: "18", height: "18", x: "3", y: "3", rx: "2", ry: "2" }],
    ["line", { x1: "3", x2: "21", y1: "9", y2: "9" }],
    ["line", { x1: "3", x2: "21", y1: "15", y2: "15" }],
    ["line", { x1: "9", x2: "9", y1: "9", y2: "21" }],
    ["line", { x1: "15", x2: "15", y1: "9", y2: "21" }],
  ],
  FileArchive: [
    ["path", { d: "M13.659 22H18a2 2 0 0 0 2-2V8a2.4 2.4 0 0 0-.706-1.706l-3.588-3.588A2.4 2.4 0 0 0 14 2H6a2 2 0 0 0-2 2v11.5" }],
    ["path", { d: "M14 2v5a1 1 0 0 0 1 1h5" }],
    ["path", { d: "M8 12v-1" }],
    ["path", { d: "M8 18v-2" }],
    ["path", { d: "M8 7V6" }],
    ["circle", { cx: "8", cy: "20", r: "2" }],
  ],
  Folder: [
    ["path", { d: "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" }],
  ],
  File: FILE_BODY,
  Globe: [
    ["circle", { cx: "12", cy: "12", r: "10" }],
    ["path", { d: "M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" }],
    ["path", { d: "M2 12h20" }],
  ],
} satisfies Record<string, Node>;

type IconName = keyof typeof ICONS;

/** Colour token (the `c-ft-<token>` class; its colours live in chat.css). */
export type FileToken = "data" | "js" | "py" | "doc" | "web" | "img" | "sheet" | "pdf" | "zip" | "folder" | "file";

const BY_EXT: Record<string, FileToken> = {};
for (const [token, exts] of Object.entries({
  data: "json yaml yml toml",
  js: "ts tsx js jsx mjs",
  py: "py ipynb",
  doc: "md txt rst",
  web: "html css",
  img: "png jpg jpeg gif svg webp tif tiff",
  sheet: "csv tsv parquet xlsx arrow",
  pdf: "pdf",
  zip: "zip tar gz",
})) {
  for (const e of exts.split(" ")) BY_EXT[e] = token as FileToken;
}

const ICON_OF: Record<FileToken, IconName> = {
  data: "Braces",
  js: "FileCode",
  py: "FileCode",
  doc: "FileText",
  web: "FileCode",
  img: "Image",
  sheet: "Sheet",
  pdf: "FileText",
  zip: "FileArchive",
  folder: "Folder",
  file: "File",
};

/** Which icon family a local path gets: by extension, `folder` for a trailing
 *  slash, `file` for anything unknown. */
export function fileIconToken(path: string): FileToken {
  if (path.endsWith("/")) return "folder";
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "file";
  return BY_EXT[base.slice(dot + 1).toLowerCase()] ?? "file";
}

function escapeAttr(v: string): string {
  return v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

function svgOf(name: IconName): string {
  const inner = ICONS[name]
    .map(([tag, attrs]) => {
      const a = Object.entries(attrs)
        .map(([k, v]) => ` ${k}="${escapeAttr(v)}"`)
        .join("");
      return `<${tag}${a}/>`;
    })
    .join("");
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="100%" height="100%" fill="none"` +
    ` stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`
  );
}

/** The `<span>` a local-file link wears before its text. */
export function localLinkIconHtml(path: string): string {
  const token = fileIconToken(path);
  return `<span class="c-link-ico c-ft-${token}" aria-hidden="true">${svgOf(ICON_OF[token])}</span>`;
}

/** Hosts whose `/favicon.ico` failed to load: they render the globe directly
 *  from then on, so a dead host costs one failed request per page load. */
const failedHosts = new Set<string>();
export function markHostFailed(host: string): void {
  failedHosts.add(host);
}
export function resetFailedHosts(): void {
  failedHosts.clear();
}

/** The globe a failed favicon is replaced by. */
export function globeHtml(): string {
  return `<span class="c-link-ico c-link-globe" aria-hidden="true">${svgOf("Globe")}</span>`;
}


/** Code hosts draw their own mark instead of a fetched favicon (GitHub's is a
 *  black glyph, near-invisible on dark). GitHub's uses currentColor, so it takes
 *  the link's colour; GitLab keeps its brand fills. Bitbucket is skipped: its
 *  mark needs a gradient, whose id would collide across inline copies. */
const GITHUB_BRAND =
  `<path fill-rule="evenodd" fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8C0 11.54 2.29 14.53 5.47 15.59C5.87 15.66 6.02 15.42 6.02 15.21C6.02 15.02 6.01 14.39 6.01 13.72C4 14.09 3.48 13.23 3.32 12.78C3.23 12.55 2.84 11.84 2.5 11.65C2.22 11.5 1.82 11.13 2.49 11.12C3.12 11.11 3.57 11.7 3.72 11.94C4.44 13.15 5.59 12.81 6.05 12.6C6.12 12.08 6.33 11.73 6.56 11.53C4.78 11.33 2.92 10.64 2.92 7.58C2.92 6.71 3.23 5.99 3.74 5.43C3.66 5.23 3.38 4.41 3.82 3.31C3.82 3.31 4.49 3.1 6.02 4.13C6.66 3.95 7.34 3.86 8.02 3.86C8.7 3.86 9.38 3.95 10.02 4.13C11.55 3.09 12.22 3.31 12.22 3.31C12.66 4.41 12.38 5.23 12.3 5.43C12.81 5.99 13.12 6.7 13.12 7.58C13.12 10.65 11.25 11.33 9.47 11.53C9.76 11.78 10.01 12.26 10.01 13.01C10.01 14.08 10 14.94 10 15.21C10 15.42 10.15 15.67 10.55 15.59C13.71 14.53 16 11.53 16 8C16 3.58 12.42 0 8 0Z"/>`;
const GITLAB_BRAND =
  `<path d="m31.46 12.78-.04-.12-4.35-11.35A1.14 1.14 0 0 0 25.94.6c-.24 0-.47.1-.66.24-.19.15-.33.36-.39.6l-2.94 9h-11.9l-2.94-9A1.14 1.14 0 0 0 6.07.58a1.15 1.15 0 0 0-1.14.72L.58 12.68l-.05.11a8.1 8.1 0 0 0 2.68 9.34l.02.01.04.03 6.63 4.97 3.28 2.48 2 1.52a1.35 1.35 0 0 0 1.62 0l2-1.52 3.28-2.48 6.67-5h.02a8.09 8.09 0 0 0 2.7-9.36Z" fill="#E24329"/><path d="m31.46 12.78-.04-.12a14.75 14.75 0 0 0-5.86 2.64l-9.55 7.24 6.09 4.6 6.67-5h.02a8.09 8.09 0 0 0 2.67-9.36Z" fill="#FC6D26"/><path d="m9.9 27.14 3.28 2.48 2 1.52a1.35 1.35 0 0 0 1.62 0l2-1.52 3.28-2.48-6.1-4.6-6.07 4.6Z" fill="#FCA326"/><path d="M6.44 15.3a14.71 14.71 0 0 0-5.86-2.63l-.05.12a8.1 8.1 0 0 0 2.68 9.34l.02.01.04.03 6.63 4.97 6.1-4.6-9.56-7.24Z" fill="#FC6D26"/>`;

function brandFor(host: string): { viewBox: string; body: string } | null {
  const h = host.toLowerCase();
  if (h === "github.com" || h.endsWith(".github.com") || h === "raw.githubusercontent.com")
    return { viewBox: "0 0 16 16", body: GITHUB_BRAND };
  if (h === "gitlab.com") return { viewBox: "0 0 32 32", body: GITLAB_BRAND };
  return null;
}

/** The favicon an http(s) link wears, or "" for any other href. The site's own
 *  `/favicon.ico` — no third-party favicon service sees what the chat links to. */
export function faviconHtml(href: string): string {
  let u: URL;
  try {
    u = new URL(href);
  } catch {
    return "";
  }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname) return "";
  const brand = brandFor(u.hostname);
  if (brand)
    return (
      `<span class="c-link-ico c-link-brand" aria-hidden="true"><svg xmlns="http://www.w3.org/2000/svg"` +
      ` viewBox="${brand.viewBox}" width="100%" height="100%">${brand.body}</svg></span>`
    );
  if (failedHosts.has(u.hostname)) return globeHtml();
  const host = escapeAttr(u.hostname);
  return (
    `<img class="c-link-ico c-link-fav" src="${u.protocol}//${escapeAttr(u.host)}/favicon.ico" alt=""` +
    ` width="14" height="14" loading="lazy" referrerpolicy="no-referrer" data-host="${host}">`
  );
}

const VOID_TAGS = new Set(["img", "br", "hr", "input", "wbr"]);

/** Length of the first chunk of rendered link HTML: a leading `http(s)://`, a
 *  whole first element (so inline code stays intact), an entity, or the first
 *  code point. */
function leadLength(html: string): number {
  const scheme = /^https?:\/\//i.exec(html);
  if (scheme) return scheme[0].length;
  if (html[0] === "<") {
    const open = /^<([a-zA-Z][\w-]*)\b[^>]*>/.exec(html);
    if (!open) return 1;
    const name = open[1].toLowerCase();
    if (VOID_TAGS.has(name) || open[0].endsWith("/>")) return open[0].length;
    const re = new RegExp(`<(/?)${name}\\b[^>]*>`, "gi");
    re.lastIndex = open[0].length;
    let depth = 1;
    for (let m = re.exec(html); m; m = re.exec(html)) {
      depth += m[1] ? -1 : 1;
      if (depth === 0) return m.index + m[0].length;
    }
    return html.length;
  }
  const ent = /^&(#\d+|#x[0-9a-f]+|\w+);/i.exec(html);
  if (ent) return ent[0].length;
  return html.length ? String.fromCodePoint(html.codePointAt(0)!).length : 0;
}

/** Icon plus the first chunk of the link text in one nowrap span, so the icon
 *  can never be stranded at the end of a line away from its text. */
export function withLeadHtml(iconHtml: string, textHtml: string): string {
  if (!iconHtml) return textHtml;
  const n = leadLength(textHtml);
  return `<span class="c-link-lead">${iconHtml}${textHtml.slice(0, n)}</span>${textHtml.slice(n)}`;
}
