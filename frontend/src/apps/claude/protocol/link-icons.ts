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
  if (failedHosts.has(u.hostname)) return globeHtml();
  const host = escapeAttr(u.hostname);
  return (
    `<img class="c-link-ico c-link-fav" src="${u.protocol}//${escapeAttr(u.host)}/favicon.ico" alt=""` +
    ` width="14" height="14" loading="lazy" referrerpolicy="no-referrer" data-host="${host}">`
  );
}
