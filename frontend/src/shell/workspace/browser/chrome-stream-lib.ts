// The pure half of a streamed tab (ChromeStream.tsx, D1812): what a frame's
// bytes say, and where a point of the slot is in the page.

/** What a frame says of itself: the page's viewport in its CSS px, its zoom,
 *  and the number its receipt names. */
export interface FrameHead {
  w: number;
  h: number;
  z: number;
  s: number;
}

/** A frame as the server sends it: two bytes of length, the head as JSON, a
 *  JPEG. Null for anything else. */
export function readFrame(buf: ArrayBuffer): { head: FrameHead; jpeg: Uint8Array<ArrayBuffer> } | null {
  if (buf.byteLength < 2) return null;
  const n = new DataView(buf).getUint16(0);
  if (buf.byteLength < 2 + n) return null;
  try {
    const head = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 2, n))) as FrameHead;
    return head.w > 0 && head.h > 0 && head.z > 0 ? { head, jpeg: new Uint8Array(buf, 2 + n) } : null;
  } catch {
    return null;
  }
}

/** A point of the slot (its own px) in the page's CSS px; null outside the
 *  page, or before its first frame. */
export function pagePoint(x: number, y: number, head: FrameHead | null): { x: number; y: number } | null {
  if (!head || x < 0 || y < 0 || x >= head.w * head.z || y >= head.h * head.z) return null;
  return { x: Math.round((x / head.z) * 100) / 100, y: Math.round((y / head.z) * 100) / 100 };
}

/** The page's step a key asks for, as a browser's own window takes it:
 *  reload (⌘R / Ctrl+R, F5), back and forward (⌘[ ⌘] on a Mac, Alt+← Alt+→
 *  elsewhere: on a Mac those move the caret by a word). */
export function navKey(
  e: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean },
  mac: boolean,
): "back" | "forward" | "reload" | null {
  const mod = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (mod && !e.altKey && e.key.toLowerCase() === "r") return "reload";
  if (!e.metaKey && !e.ctrlKey && !e.altKey && e.key === "F5") return "reload";
  if (mac && mod && !e.altKey && !e.shiftKey) return e.key === "[" ? "back" : e.key === "]" ? "forward" : null;
  if (!mac && e.altKey && !e.ctrlKey && !e.metaKey) return e.key === "ArrowLeft" ? "back" : e.key === "ArrowRight" ? "forward" : null;
  return null;
}

/** What the page asks the person (the server's `ask`). */
export interface PageAsk {
  key: string;
  kind: "alert" | "confirm" | "prompt" | "beforeunload" | "auth" | "external" | "files";
  host?: string;
  text?: string;
  value?: string;
  /** Not its first dialog here: "don't show more" is offered. */
  again?: boolean;
  url?: string;
  scheme?: string;
  multiple?: boolean;
}

/** May the shell hand `url` to another app? The server asks only for such a
 *  link; this document would RUN a script address, so it checks again. */
export function isExternalLink(url: string | undefined): url is string {
  try {
    return !/^(https?|javascript|data|blob|about|file|filesystem|view-source):$/.test(new URL(url ?? "").protocol);
  } catch {
    return false;
  }
}

export function askTitle(a: PageAsk): string {
  switch (a.kind) {
    case "external":
      return `Open this “${a.scheme}” link in another app?`;
    case "auth":
      return `${a.host} asks for a user name and password`;
    case "beforeunload":
      return "Leave this page?";
    case "files":
      return "Choose a file for the page";
    default:
      return a.host ? `${a.host} says` : "This page says";
  }
}
