// URL forms the path bar (Ctrl/Cmd+L, Breadcrumb) accepts besides a plain
// local path: file:// only — a pure client-side rewrite to the local path it
// names. No server round trip: the explorer already browses the whole
// filesystem, so a file URL is just a spelling of a path the user could have
// typed.
//
// Anything else (http://, ftp://, …) is rejected by name rather than silently
// treated as a path — "https:/home" is not a folder anyone meant to open.

// A scheme prefix, per RFC 3986's scheme grammar plus the "//" authority
// marker. Requiring "//" is what keeps a Windows path ("C:\Users") and a
// relative path with a colon out of this branch entirely.
const SCHEME_RE = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//;

// The lowercased scheme of a URL-looking string, else null (= treat as a path).
export function urlScheme(value: string): string | null {
  const m = SCHEME_RE.exec(value);
  return m ? m[1].toLowerCase() : null;
}

// file:// URL -> local path. Throws (message is user-facing) for a form that
// names no local file.
export function fileUrlToPath(url: string): string {
  const rest = url.slice("file://".length);
  const slash = rest.indexOf("/");
  const host = slash === -1 ? rest : rest.slice(0, slash);
  // "file://server/share" is a remote UNC location, not a local path — the
  // only hosts that mean "this machine" are the empty one and localhost.
  if (host && host.toLowerCase() !== "localhost") {
    throw new Error(`Can't open a file:// URL on another host (${host})`);
  }
  let path = slash === -1 ? "" : rest.slice(slash);
  try {
    path = decodeURIComponent(path);
  } catch {
    throw new Error("That file:// URL is not valid percent-encoding");
  }
  if (!path) throw new Error("That file:// URL names no path");
  // A bare drive ("file:///C:") is the drive root.
  if (/^\/[A-Za-z]:$/.test(path)) return path.slice(1) + "/";
  // A Windows file URL roots the drive under the authority's slash
  // ("file:///C:/Users/x") — drop it; on POSIX the leading slash IS the root.
  return dropFileUrlDriveSlash(path);
}

// "/C:/x" (the authority's slash still in front of a drive letter) -> "C:/x".
// A separator after the colon is required, so a POSIX "/a:notes" stays rooted
// and a bare "/C:" is left alone (it is not a drive root here).
export function dropFileUrlDriveSlash(path: string): string {
  return /^\/[A-Za-z]:[\\/]/.test(path) ? path.slice(1) : path;
}

// A Windows drive-letter absolute path ("C:\x" or "C:/x"). The ONE definition
// of that shape for the frontend: a backslash is a legal POSIX filename
// character, so anything that rewrites backslashes must gate on this first.
export const DRIVE_ABS = /^[A-Za-z]:[\\/]/;

export function isDriveAbs(p: string): boolean {
  return DRIVE_ABS.test(p);
}

// Whether this shell talks to a server on Windows. It decides ONE thing: that
// a path starting "//" is a UNC share ("//server/share/x") and not a POSIX
// path with a doubled slash. Learned from the server's own paths, never from
// the browser: getConfig() reports it (home is a drive or UNC path), and a
// page URL that decodes to a drive or UNC path proves it before config loads.
// False on macOS and Linux for the life of the page, so nothing there changes.
let windowsHost = false;

export function noteWindowsHost(on: boolean): void {
  windowsHost = on;
}

export function isWindowsHost(): boolean {
  return windowsHost;
}

const LONG_PREFIX = "\\\\?\\";
const LONG_UNC = /^\\\\\?\\UNC\\/i;
const DEVICE_NS = "\\\\.\\";

// A UNC path in its canonical spelling ("//server/share/x"). Only on a
// Windows host: see `windowsHost`.
export function isUncPath(p: string): boolean {
  return windowsHost && p.startsWith("//") && !p.startsWith("///");
}

// The shell's canonical spelling of a path. Mirrors fused_render/paths.py
// `canon`, and must: both sides key stores and URLs on it.
//   - a drive path: forward slashes, UPPER-CASE drive letter ("C:/Users/x");
//   - a backslash UNC path: "//server/share/x";
//   - the "\\?\" long-path prefix is dropped;
//   - every other string (a POSIX path, where a backslash is a legal filename
//     character) is returned untouched.
export function canonFsPath(p: string): string {
  let s = String(p);
  if (s.startsWith(LONG_PREFIX)) {
    if (LONG_UNC.test(s)) s = "\\\\" + s.slice(8);
    else if (/^[A-Za-z]:(?:[\\/]|$)/.test(s.slice(4))) s = s.slice(4);
    else return s; // "\\?\Volume{guid}\…" has no shorter spelling
  }
  if (DRIVE_ABS.test(s)) return s[0].toUpperCase() + s.slice(1).replace(/\\/g, "/");
  if (s.startsWith("\\\\") && !s.startsWith(DEVICE_NS) && !s.startsWith(LONG_PREFIX)) {
    return "//" + s.slice(2).replace(/\\/g, "/").replace(/^\/+/, "");
  }
  return s;
}

// An absolute path on any host the server runs on: POSIX "/x", a drive path
// ("C:\x", "C:/x") or a UNC path ("\\host\share"). Use this instead of
// `startsWith("/")`, which is false for every Windows path. Shape-based, so
// it is right for a path that came from another machine (a transcript).
export function isAbsFsPath(p: string | null | undefined): boolean {
  return typeof p === "string" && (p.startsWith("/") || DRIVE_ABS.test(p) || p.startsWith("\\\\"));
}

// What two spellings of one path share: canonical form, no trailing slash (a
// root keeps its own), and case folded for a Windows path, whose filesystem
// ignores case. For comparing and deduping only: never shown, never sent.
export function fsPathKey(p: string): string {
  const s = canonFsPath(p);
  if (!s) return s;
  const windows = DRIVE_ABS.test(s) || /^[A-Za-z]:$/.test(s) || isUncPath(s);
  let t = s.replace(/\/+$/, "");
  if (!t) return "/";
  if (/^[A-Za-z]:$/.test(t)) t += "/";
  return windows ? t.toLowerCase() : t;
}

export function sameFsPath(a: string, b: string): boolean {
  return fsPathKey(a) === fsPathKey(b);
}

// Whether `path` is `root` or beneath it, by fsPathKey (so "c:\X\y" is within
// "C:/x"). Segment-aware: "/a/bc" is not within "/a/b".
export function isWithinFsPath(path: string, root: string): boolean {
  if (!path || !root) return false;
  const p = fsPathKey(path);
  const r = fsPathKey(root);
  return p === r || p.startsWith(r.endsWith("/") ? r : r + "/");
}

// The root a path hangs from, when that root has a NAME: a drive ("C:/",
// shown "C:") or a UNC share ("//server/share"). null for a POSIX path, whose
// root is the nameless "/". `parts` are the segments below the root. The path
// bar's three crumb strips all draw from this.
export function namedFsRoot(p: string): { root: string; label: string; parts: string[] } | null {
  const s = canonFsPath(p);
  const split = (rest: string) => rest.split("/").filter((x) => x.length > 0);
  if (DRIVE_ABS.test(s) || /^[A-Za-z]:$/.test(s)) {
    return { root: s.slice(0, 2) + "/", label: s.slice(0, 2), parts: split(s.slice(2)) };
  }
  if (isUncPath(s)) {
    const all = split(s);
    if (all.length < 2) return { root: s.replace(/\/+$/, ""), label: s.replace(/\/+$/, ""), parts: [] };
    const root = "//" + all[0] + "/" + all[1];
    return { root, label: root, parts: all.slice(2) };
  }
  return null;
}

// An `s3://bucket/key` explorer LOCATION (platform/lib/remote.ts) — not a
// filesystem path, and never to be handed to a local route. Defined here, in
// the dependency-free codec module, because the codec itself needs it;
// remote.ts re-exports it as part of the remote surface.
export function isRemoteLocation(p: string | null | undefined): boolean {
  return typeof p === "string" && p.startsWith("s3://");
}

// Windows fs paths are rooted at a drive letter ("C:/..."), not at "/": the
// shell's canonical form adds a leading slash only for POSIX paths. A bare
// drive ("C:", how a drive root decodes from a URL whose segment split drops
// the trailing slash) becomes "C:/" -- bare "C:" is cwd-relative.
//
// A first segment of `s3:` is a REMOTE location: `/explorer/view/s3%3A/b/k`
// (encodeFsPathSegments drops the "//" as an empty segment) decodes back to
// `s3://b/k`. The URL never carries a prefix's trailing "/" — the server's
// stat decides file vs folder — except the bucket root, which is always
// `s3://b/`. A slash already present in `joined` is kept.
// Limits: a key with an empty segment (`a//b`) or a `.`/`..` segment cannot be
// addressed — this codec drops empty segments and the browser normalises dot
// segments out of the URL; the server refuses `.`/`..` keys anyway.
//
// A first segment that starts with two backslashes is a UNC server: a URL
// cannot hold the empty segments of "//server", so encodeFsPathSegments marks
// the server name instead ("%5C%5Cserver/share/x").
export function rootedFsPath(joined: string): string {
  if (joined === "s3:" || joined.startsWith("s3:/")) {
    const rest = joined.slice(3).replace(/^\/+/, "");
    return "s3://" + rest + (rest && !rest.includes("/") ? "/" : "");
  }
  if (/^[A-Za-z]:$/.test(joined)) {
    windowsHost = true;
    return joined.toUpperCase() + "/";
  }
  if (/^[A-Za-z]:\//.test(joined)) {
    windowsHost = true;
    return joined[0].toUpperCase() + joined.slice(1);
  }
  if (joined.startsWith("\\\\")) {
    windowsHost = true;
    return canonFsPath(joined);
  }
  return "/" + joined;
}

// A fs path as URL path segments (no leading slash). Only a drive-letter path
// has its backslashes folded -- on POSIX a backslash is a legal filename
// character and round-trips untouched.
export function encodeFsPathSegments(fsPath: string): string {
  const canonical = canonFsPath(fsPath);
  const parts = canonical
    .replace(/^\/+/, "")
    .split("/")
    .filter((s) => s.length > 0);
  // A UNC path: the backslash spelling always is one; "//x/y" only on Windows.
  const unc = canonical.startsWith("//") && (String(fsPath).startsWith("\\\\") || isUncPath(canonical));
  if (unc && parts.length) parts[0] = "\\\\" + parts[0];
  return parts.map(encodeURIComponent).join("/");
}

// The folder a path lives in, in canonical form. A drive path's parent never
// drops below its root ("C:/x" -> "C:/", never the cwd-relative "C:"); POSIX
// bottoms out at "/"; a UNC path bottoms out at its "//server/share".
// Backslashes split only drive and UNC paths (canonFsPath), so "/tmp/a\\b" ->
// "/tmp".
export function parentFsPath(p: string): string {
  const s = canonFsPath(p);
  if (isUncPath(s) || (s.startsWith("//") && String(p).startsWith("\\\\"))) {
    const parts = s.slice(2).split("/").filter(Boolean);
    return "//" + parts.slice(0, Math.max(2, parts.length - 1)).join("/");
  }
  const drive = /^[A-Za-z]:/.test(s) && isDriveAbs(s) ? s.slice(0, 2) : "";
  const body = s.slice(drive.length).replace(/\/+$/, "");
  const i = body.lastIndexOf("/");
  return drive + (i <= 0 ? "/" : body.slice(0, i));
}
