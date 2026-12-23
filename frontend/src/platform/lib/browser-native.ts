// BROWSER TABS, THE NATIVE SEAM (SPEC §58): in the macOS app's Chromium window,
// with `browser_tabs_enabled` on, a web link opens as a tab of the
// window — a `/browser?url=…` shell page whose "slot" the native side covers
// with a real Chromium view. Only the window's TOP document (the workspace
// host) talks to native: messages go out as one JSON string each on the
// `fusedBrowser` handler, and native answers with `fused:browser-native`
// events on that document. The page inside a tab reaches native only through
// the host (workspace-bridge `browser`).
//
// No handler (a plain browser, the WebKit window, an older app) = a stand-in
// where the server can draw tabs itself (browser-chrome.ts, D1812), else the
// feature does not exist: nothing here posts, and no caller branches on it.
//
// Platform layer and DOM-light: the message types, the combo spelling of a
// key press and the one boot decision. The host's controller is
// shell/workspace/browser/browser-host.ts.
import { isMac } from "./platform";
import { DEFAULT_SEARCH_HOTKEY, keyName, parseSearchSpec } from "./search-key";

// The two names a Python test pins against the native half: one line each.
export const BROWSER_NATIVE_HANDLER = "fusedBrowser";
export const BROWSER_NATIVE_EVENT = "fused:browser-native";

export const BROWSER_PROTOCOL_VERSION = 1;

/** A view id: made by the page (or by native, for a popup it already made). */
export const VIEW_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
export function isViewId(id: unknown): id is string {
  return typeof id === "string" && VIEW_ID_RE.test(id);
}

/** A browser profile's id (D1741, BT-15): it becomes a path part on the
 *  server, so nothing else is ever sent or taken. */
export const PROFILE_ID_RE = /^bp_[0-9a-f]{12}$/;
export function isProfileId(id: unknown): id is string {
  return typeof id === "string" && PROFILE_ID_RE.test(id);
}

/** `[x, y, width, height]` in HOST viewport CSS px. */
export type BrowserRect = [number, number, number, number];
/** A hole cut out of a view: a rect plus its corner radius. */
export type BrowserHole = [number, number, number, number, number];
/** A scrim's colour: r, g, b 0–255, a 0–1. */
export type BrowserRgba = [number, number, number, number];

export interface BrowserSyncView {
  id: string;
  /** Loaded only when this sync creates the view. */
  url: string | null;
  /** Null: the view is hidden (kept alive). */
  rect: BrowserRect | null;
  holes: BrowserHole[];
  /** A modal scrim is up: the whole view ignores the pointer. */
  block: boolean;
  dim: BrowserRgba | null;
  /** The profile the view is made in (D1741): read only when this sync
   *  creates it — a view's profile is fixed for its life. Absent: the
   *  shared store, as before profiles. */
  profile?: string;
  /** The chat this tab carries (`chat=` in its address, D1742): the chat's
   *  browser tools act on this view (D1745). Absent: none. */
  chat?: string;
}

export type BrowserNavStep = "back" | "forward" | "reload" | "stop" | "zoom_in" | "zoom_out";

/** Page → native, from the host document only. */
export type BrowserNativeMessage =
  | { op: "hello"; v: number; keys: string[] }
  | { op: "bye" }
  /** `front`: the view of the browser tab the window shows, even while a
   *  picture or the host's UI stands in for it (D1745); null when none. */
  | { op: "sync"; dpr: number; views: BrowserSyncView[]; front?: string | null }
  | { op: "nav"; id: string; do: "load"; url: string }
  | { op: "nav"; id: string; do: BrowserNavStep }
  | { op: "focus"; id: string | null }
  | { op: "external"; url: string }
  | { op: "devtools"; id: string }
  | { op: "shot"; id: string; n: number }
  /** The element of the view at (`x`, `y`), in the view's own pixels; `w`
   *  the view's width in them (a zoomed page maps back to CSS pixels). */
  | { op: "pick"; id: string; n: number; x: number; y: number; w: number }
  | { op: "key"; n: number; handled: boolean }
  /** The tab bar's Listen switch (D1781 / SPEC BT-26). */
  | { op: "listen"; id: string; on: boolean }
  /** The bar's site permissions control (D1788 / SPEC BT-31). */
  | { op: "perm"; id: string; do: "get" | "reset" }
  | { op: "perm"; id: string; do: "set"; kind: SitePermissionKind; state: SitePermissionState };

/** A kind the bar's site permissions control lists (D1788). */
export type SitePermissionKind = "camera" | "microphone" | "geolocation" | "clipboard";
export const SITE_PERMISSION_KINDS: readonly SitePermissionKind[] = ["camera", "microphone", "geolocation", "clipboard"];
/** A site's answer for one kind: kept yes, not answered, kept no. */
export type SitePermissionState = "allow" | "ask" | "block";

/** What a `/browser` page asks of ITS view, through the host (the host adds
 *  the id). */
export type BrowserCommand =
  | { op: "nav"; do: "load"; url: string }
  | { op: "nav"; do: BrowserNavStep }
  | { op: "focus" }
  | { op: "devtools" }
  /** A picture of the view as it is now, answered by a `shot` event with
   *  the same `n` (D1708). */
  | { op: "shot"; n: number }
  /** The element of the view at a point (BT-13), answered by a `pick` event
   *  with the same `n`. */
  | { op: "pick"; n: number; x: number; y: number; w: number }
  /** Claude listens to this tab's call, or stops (D1781). */
  | { op: "listen"; on: boolean }
  /** This tab's site's permissions (D1788): read them (a `site-perms`
   *  event answers), change one kind, or forget them all. */
  | { op: "perm"; do: "get" | "reset" }
  | { op: "perm"; do: "set"; kind: SitePermissionKind; state: SitePermissionState };

/** One element of a web page, as a `pick` describes it: its `id` and/or
 *  its `tag:nth-of-type(n)` path from <body> (ann/geometry `pathOf`), its
 *  tag, its leading text, and its box [left, top, width, height] in the
 *  view's pixels. */
export interface BrowserPickedElement {
  id: string;
  path: string;
  tag: string;
  text: string;
  rect: [number, number, number, number];
}

/** What this window's tab host can do (D1810, SPEC BT-36; the server's
 *  `browser_caps`). A control is drawn only where its capability is true:
 *  - `drive`: the chat's browser tools act on its tabs;
 *  - `listen`: a tab's call can be heard and transcribed here;
 *  - `perm`: it answers `perm` (site permissions);
 *  - `media`: pages can use the camera and microphone;
 *  - `share`: pages can share the screen. */
export interface BrowserCaps {
  drive: boolean;
  listen: boolean;
  perm: boolean;
  media: boolean;
  share: boolean;
}

/** No host, no hello yet, or a hello that does not say. */
export const NO_BROWSER_CAPS: BrowserCaps = Object.freeze({ drive: false, listen: false, perm: false, media: false, share: false });

/** What THIS SERVER's own app can do with its browser tabs (`/api/config`
 *  `browser_caps`), read once per document before its first render, beside
 *  the Browser switch. The chat's controls follow it: they work through the
 *  server, from a window with no tab host of its own too. A window that has
 *  one starts on it until its hello says (no control pops in). */
let serverCaps: BrowserCaps = NO_BROWSER_CAPS;

export function seedServerBrowserCaps(config: { browser_caps?: unknown } | null | undefined): void {
  serverCaps = capsOf(config?.browser_caps);
}

export function serverBrowserCaps(): BrowserCaps {
  return serverCaps;
}

function capsOf(v: unknown): BrowserCaps {
  if (!v || typeof v !== "object") return NO_BROWSER_CAPS;
  const c = v as Record<string, unknown>;
  return { drive: c.drive === true, listen: c.listen === true, perm: c.perm === true, media: c.media === true, share: c.share === true };
}

/** Native → page, dispatched on the host document. */
export type BrowserNativeEvent =
  /** `profiles`: native can make a view in a profile's own store (D1741);
   *  null when an older native does not say. */
  /** `pick`: native answers a `pick` (BT-13); false when an older native
   *  does not say. */
  /** `caps`: what the host can do (D1810). Said again when it changes. */
  | { type: "hello"; v: number; profiles: boolean | null; pick: boolean; caps: BrowserCaps }
  | { type: "state"; id: string; url: string; title: string; loading: boolean; back: boolean; forward: boolean }
  | { type: "icon"; id: string; href: string }
  /** `url` null only with `view`: a popup opened blank that sets its own
   *  location afterwards (a sign-in window). */
  /** `profile`: the opener's (a web page's link or popup lands in it,
   *  D1741), or null. */
  /** `fresh`: always a new tab (the chat's own, D1745), never one already on `url`. */
  | { type: "open"; url: string | null; view: string | null; from: string | null; profile: string | null; fresh?: boolean }
  | { type: "fail"; id: string; url: string; code: number; text: string }
  | { type: "crash"; id: string }
  | { type: "close"; id: string }
  /** The keyboard is this view's: only from the stand-in of a streamed tab
   *  (browser-chrome.ts, D1812), whose page forwards its keys itself. */
  | { type: "focus"; id: string }
  /** The answer to a `shot`: a PNG data URL, or null (no picture). */
  | { type: "shot"; id: string; n: number; data: string | null }
  /** The answer to a `pick`: the element, or null (none there, or no answer). */
  | { type: "pick"; id: string; n: number; el: BrowserPickedElement | null }
  | { type: "key"; n: number; combo: string }
  /** The chat's browser tools are driving this view (`on`), or let go;
   *  `chat`: the session driving it (D1745). */
  | { type: "drive"; id: string; on: boolean; chat: string | null }
  /** A page of this view shares the screen (`on`), or stopped (D1785). */
  | { type: "share"; id: string; on: boolean }
  /** Show the tab of this view: the chat's browser_show (D1745). */
  | { type: "show"; id: string }
  /** What this view's page captures now, as the engine counts it (D1788). */
  | { type: "capture"; id: string; camera: boolean; microphone: boolean }
  /** A request answered from a remembered Allow, the first time this run
   *  for the site (D1788): the bar says so for a moment. */
  | { type: "perm-hint"; id: string; site: string; kinds: SitePermissionKind[] }
  /** This view's site's permissions, for the bar's popover (D1788);
   *  `reload`: a kind just blocked is still in use until the page reloads. */
  | {
      type: "site-perms";
      id: string;
      site: string;
      perms: Record<SitePermissionKind, SitePermissionState>;
      inUse: { camera: boolean; microphone: boolean };
      reload: boolean;
    }
  /** A video or audio element of this view's page failed on a format the
   *  engine cannot play. */
  | { type: "media"; id: string }
  /** The view's Listen switch (D1781 / SPEC BT-26): `detail` one plain line
   *  (a permission to give, an error and its fix), `site` what it listens to. */
  | { type: "listen"; id: string; state: ListenState; detail: string | null; site: string | null }
  /** The view's live listening picture, 4 times a second while it listens
   *  (D1786): levels 0..1, ever heard, the last lines. */
  | {
      type: "listen-live";
      id: string;
      others: number;
      you: number;
      heardOthers: boolean;
      heardYou: boolean;
      youMuted: boolean;
      youOn: boolean;
      sources: number;
      since: number;
      lines: { who: "Others" | "You"; text: string; final: boolean; speaker?: string }[];
      /** The call's own captions (D1787). */
      captions: ListenCaptions;
      /** The capture's few facts for the view's Details (D1787). */
      diag: ListenDiag;
      /** Who the page marks speaking now (D1787), or null. */
      speaking: string | null;
    }
  /** The page entered (`on`) or left its own full screen, a video's
   *  (D1784): the suggestion pills on the page step aside while it is. */
  | { type: "fullscreen"; id: string; on: boolean }
  /** A chat a call started for this view (D1791/D1792): the page binds it. */
  | { type: "call-chat"; id: string; chat: string }
  /** An ended call's notes (D1792): being written, saved, pending, too short
   *  to summarise, or not summarised (preference off); `transcript`: the
   *  call's transcript file ("" if none); `shown`: the tab was on screen as it
   *  ended. */
  | { type: "call-notes"; id: string; state: CallNotesState; site: string; path: string; transcript: string; chat: string; shown: boolean };

export type CallNotesState = "summarising" | "saved" | "pending" | "short" | "off";
const CALL_NOTES_STATES: readonly CallNotesState[] = ["summarising", "saved", "pending", "short", "off"];

/** The call's captions: no reader for the site, off, on, giving lines, or
 *  used as the transcript while the call's audio is silent (D1787). */
export type ListenCaptions = "none" | "off" | "on" | "lines" | "used";
const LISTEN_CAPTIONS: readonly ListenCaptions[] = ["none", "off", "on", "lines", "used"];
/** Voice streams found, sound reaching the page (null: unknown), captured
 *  by the tap, the way it taps (D1787). */
export interface ListenDiag {
  streams: number;
  arriving: boolean | null;
  captured: boolean;
  way: string;
  /** Voices this call can name (D1798): a count only. */
  voices: number;
}

export type ListenState = "off" | "starting" | "listening" | "error";
const LISTEN_STATES: readonly ListenState[] = ["off", "starting", "listening", "error"];

/** A view's picture: a PNG and nothing else, so the page can paint it as a
 *  CSS background without it ever being markup. */
const SHOT_DATA_RE = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/;

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const bool = (v: unknown): boolean => v === true;
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const idOrNull = (v: unknown): string | null => (isViewId(v) ? v : null);
/** A chat's session id as native names it in a `drive` event. */
const CHAT_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

/** A `pick`'s element, copied and bounded — or null for anything that is not
 *  one (the web page it describes is untrusted). */
function pickedElementOf(v: unknown): BrowserPickedElement | null {
  if (!v || typeof v !== "object") return null;
  const e = v as Record<string, unknown>;
  const id = str(e.id).slice(0, 256);
  const path = str(e.path).slice(0, 2048);
  const rect = e.rect;
  if ((!id && !path) || !str(e.tag)) return null;
  if (!Array.isArray(rect) || rect.length !== 4 || !rect.every((n) => typeof n === "number" && Number.isFinite(n))) return null;
  return {
    id,
    path,
    tag: str(e.tag).slice(0, 32),
    text: str(e.text).slice(0, 80),
    rect: [rect[0], rect[1], rect[2], rect[3]],
  };
}

/** A native event's `detail`, copied into plain data this realm owns — or
 *  null when it is not one this version knows (ignored, never thrown on). */
export function parseBrowserNativeEvent(detail: unknown): BrowserNativeEvent | null {
  if (!detail || typeof detail !== "object") return null;
  const d = detail as Record<string, unknown>;
  switch (d.type) {
    case "hello":
      return { type: "hello", v: num(d.v), profiles: typeof d.profiles === "boolean" ? d.profiles : null, pick: d.pick === true, caps: capsOf(d.caps) };
    case "state":
      if (!isViewId(d.id)) return null;
      return { type: "state", id: d.id, url: str(d.url), title: str(d.title), loading: bool(d.loading), back: bool(d.back), forward: bool(d.forward) };
    case "icon":
      return isViewId(d.id) ? { type: "icon", id: d.id, href: str(d.href) } : null;
    case "open": {
      const view = idOrNull(d.view);
      const url = typeof d.url === "string" && d.url ? d.url : null;
      // A page to open, or a view native already made (its page comes later).
      return url || view
        ? { type: "open", url, view, from: idOrNull(d.from), profile: isProfileId(d.profile) ? d.profile : null, ...(d.fresh === true ? { fresh: true } : {}) }
        : null;
    }
    case "fail":
      return isViewId(d.id) ? { type: "fail", id: d.id, url: str(d.url), code: num(d.code), text: str(d.text) } : null;
    case "crash":
    case "close":
    case "focus":
      return isViewId(d.id) ? { type: d.type, id: d.id } : null;
    case "shot":
      return isViewId(d.id) && typeof d.n === "number"
        ? { type: "shot", id: d.id, n: d.n, data: typeof d.data === "string" && SHOT_DATA_RE.test(d.data) ? d.data : null }
        : null;
    case "pick":
      return isViewId(d.id) && typeof d.n === "number" ? { type: "pick", id: d.id, n: d.n, el: pickedElementOf(d.el) } : null;
    case "key":
      return typeof d.n === "number" && typeof d.combo === "string" ? { type: "key", n: d.n, combo: d.combo } : null;
    case "show":
      return isViewId(d.id) ? { type: "show", id: d.id } : null;
    case "media":
      return isViewId(d.id) ? { type: "media", id: d.id } : null;
    case "fullscreen":
      return isViewId(d.id) ? { type: "fullscreen", id: d.id, on: bool(d.on) } : null;
    case "listen":
      return isViewId(d.id)
        ? {
            type: "listen",
            id: d.id,
            state: LISTEN_STATES.includes(d.state as ListenState) ? (d.state as ListenState) : "off",
            detail: typeof d.detail === "string" && d.detail ? d.detail : null,
            site: typeof d.site === "string" && d.site ? d.site : null,
          }
        : null;
    case "listen-live": {
      if (!isViewId(d.id)) return null;
      const level = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);
      const lines = Array.isArray(d.lines)
        ? d.lines
            .filter(
              (l): l is { who: "Others" | "You"; text: string; final?: unknown } =>
                !!l && typeof l === "object" && ((l as { who?: unknown }).who === "Others" || (l as { who?: unknown }).who === "You") && typeof (l as { text?: unknown }).text === "string",
            )
            .slice(-3)
            .map((l) => {
              const sp = (l as { speaker?: unknown }).speaker;
              return { who: l.who, text: l.text.slice(0, 200), final: l.final === true, ...(typeof sp === "string" && sp ? { speaker: sp.slice(0, 60) } : {}) };
            })
        : [];
      const dg = d.diag && typeof d.diag === "object" ? (d.diag as Record<string, unknown>) : {};
      return {
        type: "listen-live",
        id: d.id,
        others: level(d.others),
        you: level(d.you),
        heardOthers: d.heard_others === true,
        heardYou: d.heard_you === true,
        youMuted: d.you_muted === true,
        youOn: d.you_on !== false,
        sources: typeof d.sources === "number" && Number.isInteger(d.sources) && d.sources >= 0 ? d.sources : 0,
        since: typeof d.since === "number" && Number.isFinite(d.since) ? d.since : 0,
        lines,
        captions: LISTEN_CAPTIONS.includes(d.captions as ListenCaptions) ? (d.captions as ListenCaptions) : "none",
        diag: {
          streams: typeof dg.streams === "number" && Number.isInteger(dg.streams) && dg.streams >= 0 ? dg.streams : 0,
          arriving: typeof dg.arriving === "boolean" ? dg.arriving : null,
          captured: dg.captured === true,
          way: typeof dg.way === "string" ? dg.way.slice(0, 40) : "",
          voices: typeof dg.voices === "number" && Number.isInteger(dg.voices) && dg.voices >= 0 ? dg.voices : 0,
        },
        speaking: typeof d.speaking === "string" && d.speaking ? d.speaking.slice(0, 60) : null,
      };
    }
    case "drive":
      return isViewId(d.id)
        ? { type: "drive", id: d.id, on: bool(d.on), chat: typeof d.chat === "string" && CHAT_ID_RE.test(d.chat) ? d.chat : null }
        : null;
    case "share":
      return isViewId(d.id) ? { type: "share", id: d.id, on: bool(d.on) } : null;
    case "capture":
      return isViewId(d.id) ? { type: "capture", id: d.id, camera: bool(d.camera), microphone: bool(d.microphone) } : null;
    case "perm-hint":
      return isViewId(d.id)
        ? { type: "perm-hint", id: d.id, site: str(d.site).slice(0, 253), kinds: Array.isArray(d.kinds) ? SITE_PERMISSION_KINDS.filter((k) => (d.kinds as unknown[]).includes(k)) : [] }
        : null;
    case "site-perms": {
      if (!isViewId(d.id)) return null;
      const raw = d.perms && typeof d.perms === "object" ? (d.perms as Record<string, unknown>) : {};
      const perms = {} as Record<SitePermissionKind, SitePermissionState>;
      for (const k of SITE_PERMISSION_KINDS) perms[k] = raw[k] === "allow" || raw[k] === "block" ? raw[k] : "ask";
      const use = d.in_use && typeof d.in_use === "object" ? (d.in_use as Record<string, unknown>) : {};
      return { type: "site-perms", id: d.id, site: str(d.site).slice(0, 253), perms, inUse: { camera: bool(use.camera), microphone: bool(use.microphone) }, reload: bool(d.reload) };
    }
    case "call-chat":
      return isViewId(d.id) && typeof d.chat === "string" && CHAT_ID_RE.test(d.chat) ? { type: "call-chat", id: d.id, chat: d.chat } : null;
    case "call-notes":
      return isViewId(d.id)
        ? {
            type: "call-notes",
            id: d.id,
            state: CALL_NOTES_STATES.includes(d.state as CallNotesState) ? (d.state as CallNotesState) : "pending",
            site: str(d.site).slice(0, 200),
            path: str(d.path).slice(0, 4096),
            transcript: str(d.transcript).slice(0, 4096),
            chat: typeof d.chat === "string" && CHAT_ID_RE.test(d.chat) ? d.chat : "",
            shown: d.shown === true,
          }
        : null;
    default:
      return null;
  }
}

export interface NativePort {
  postMessage(message: string): void;
}

/** The stand-in for a window with no native handler, where this server can
 *  draw tabs itself (browser-chrome.ts, D1812); null: none. */
let standIn: NativePort | null = null;
export function setBrowserStandIn(port: NativePort | null): void {
  standIn = port;
}

/** The native handler (or its stand-in, D1812), or null: only in the window's
 *  TOP document. */
export function browserNativePort(): NativePort | null {
  if (typeof window === "undefined") return null;
  try {
    if (window.parent !== window) return null;
    const w = window as unknown as { webkit?: { messageHandlers?: Record<string, NativePort | undefined> } };
    return w.webkit?.messageHandlers?.[BROWSER_NATIVE_HANDLER] ?? standIn;
  } catch {
    return null;
  }
}

/** Post one message. False when there is no handler (or it threw). */
export function postBrowserNative(msg: BrowserNativeMessage): boolean {
  const port = browserNativePort();
  if (!port) return false;
  try {
    port.postMessage(JSON.stringify(msg));
    return true;
  } catch {
    return false;
  }
}

// ---- the combo spelling: `meta+ctrl+alt+shift+<key>`, lower case ----------

/** A key press as the protocol spells keys. */
export interface KeyChord {
  meta: boolean;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  /** The protocol's key: a printable character (`t`, `1`, `[`) or a named
   *  key in lower case (`enter`, `arrowleft`, `f5`). */
  key: string;
}

export function comboOfChord(c: KeyChord): string {
  return (c.meta ? "meta+" : "") + (c.ctrl ? "ctrl+" : "") + (c.alt ? "alt+" : "") + (c.shift ? "shift+" : "") + c.key.toLowerCase();
}

// `KeyboardEvent.code` / search-spec names of the punctuation keys, as the
// character the protocol spells them with.
const PUNCT: Record<string, string> = {
  bracketleft: "[",
  bracketright: "]",
  minus: "-",
  equal: "=",
  semicolon: ";",
  quote: "'",
  backquote: "`",
  backslash: "\\",
  comma: ",",
  period: ".",
  slash: "/",
};
const CHAR_CODE: Record<string, string> = Object.fromEntries(Object.entries(PUNCT).map(([name, ch]) => [ch, name]));

/** A key name (a `KeyboardEvent.code` with `Key`/`Digit` dropped, or a
 *  search spec's) as the protocol's key. */
function protocolKey(name: string): string {
  const k = keyName(name);
  return PUNCT[k] ?? (k === "return" ? "enter" : k);
}

/** A keydown as a combo, by PHYSICAL key where it has one (⌘T is ⌘T on any
 *  layout); null for a modifier pressed alone. */
export function comboOfKeyEvent(e: { key: string; code: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }): string | null {
  if (["Meta", "Control", "Alt", "Shift", "CapsLock", "Fn"].includes(e.key)) return null;
  const key = e.code ? protocolKey(e.code) : (e.key || "").toLowerCase();
  if (!key) return null;
  return comboOfChord({ meta: e.metaKey, ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, key });
}

/** The synthetic keydown a forwarded combo becomes in the host document:
 *  cancelable and bubbling, so the document's own capture handlers (⌘T, ⌘W,
 *  the search key) take it exactly as a real press. Null for a combo with no
 *  key. */
export function keyEventInitOfCombo(combo: string): KeyboardEventInit | null {
  const parts = String(combo || "").toLowerCase().split("+");
  // `+` itself would split into empty parts: the last non-empty is the key.
  const key = parts.pop() ?? "";
  if (!key) return null;
  const mods = new Set(parts);
  const shift = mods.has("shift");
  let code: string;
  let typed: string;
  if (/^[a-z]$/.test(key)) {
    code = "Key" + key.toUpperCase();
    typed = shift ? key.toUpperCase() : key;
  } else if (/^[0-9]$/.test(key)) {
    code = "Digit" + key;
    typed = key;
  } else if (CHAR_CODE[key]) {
    const name = CHAR_CODE[key];
    code = name.charAt(0).toUpperCase() + name.slice(1).replace(/(left|right)$/, (m) => m.charAt(0).toUpperCase() + m.slice(1));
    typed = key;
  } else {
    // A named key: `arrowleft` → `ArrowLeft`, `f5` → `F5`, `enter` → `Enter`.
    const named = key.replace(/^arrow(.)/, (_, c: string) => "Arrow" + c.toUpperCase()).replace(/^page(.)/, (_, c: string) => "Page" + c.toUpperCase());
    code = named.charAt(0).toUpperCase() + named.slice(1);
    typed = key === "space" ? " " : code;
  }
  return {
    key: typed,
    code,
    metaKey: mods.has("meta"),
    ctrlKey: mods.has("ctrl"),
    altKey: mods.has("alt"),
    shiftKey: shift,
    bubbles: true,
    cancelable: true,
  };
}

/** The in-app search's shortcut (a `hotkey.py` spec, `cmd` the platform's
 *  primary key) as a combo; null when the spec is not usable. */
export function comboOfSearchSpec(spec: string, mac: boolean = isMac): string | null {
  const p = parseSearchSpec(spec);
  if (!p) return null;
  const cmd = p.mods.has("cmd");
  return comboOfChord({
    meta: mac && cmd,
    ctrl: p.mods.has("ctrl") || (!mac && cmd),
    alt: p.mods.has("alt"),
    shift: p.mods.has("shift"),
    key: protocolKey(p.key),
  });
}

/** The keys a web view hands back to the host while it has the keyboard:
 *  new tab, close tab, the address field, the profile menu (⌘⇧M, D1741),
 *  the profile's History page (⌘Y, D1743), and the search's shortcut. */
export function helloKeys(searchSpec: string | null | undefined, mac: boolean = isMac): string[] {
  // The shell's own combos use the platform's command key: ⌘ on a Mac, Control elsewhere.
  const mod = mac ? "meta" : "ctrl";
  const keys = [`${mod}+t`, `${mod}+w`, `${mod}+l`, `${mod}+shift+m`, `${mod}+y`];
  const search = comboOfSearchSpec(searchSpec || DEFAULT_SEARCH_HOTKEY, mac) ?? comboOfSearchSpec(DEFAULT_SEARCH_HOTKEY, mac);
  if (search && !keys.includes(search)) keys.push(search);
  return keys;
}

// ---- the boot decision ------------------------------------------------------

let active = false;
let helloSent = false;
const helloWaiters = new Set<() => void>();

/** Is the feature on in THIS document (decided once at boot, main.tsx)? */
export function browserTabsActive(): boolean {
  return active;
}

/** Has the hello gone out? No sync may precede it: native's hello closes
 *  any view an earlier document of the window left. */
export function browserHelloSent(): boolean {
  return helloSent;
}

/** Run `fn` once the hello has gone out (now, if it has). */
export function whenBrowserHelloSent(fn: () => void): void {
  if (helloSent) fn();
  else helloWaiters.add(fn);
}

/** How long the hello waits for the stored search shortcut before it goes
 *  with the default: the read is local, and links keep opening in the
 *  default browser until the hello lands. */
const HELLO_WAIT_MS = 1500;

/**
 * THE ONE BOOT DECISION (main.tsx, before the first render): `on` is
 * "a workspace host, the flag on, and the handler here". On: the hello goes
 * out once the stored search shortcut is read (`readSearchSpec`, bounded), with
 * the keys a web view must hand back. Handler here but `on` false: a bye, so
 * native turns link routing off and closes any view an earlier document left.
 * No handler: nothing. A shortcut changed later reaches native on the next
 * load: a second hello would close the open views.
 */
export function startBrowserTabs(on: boolean, readSearchSpec: () => Promise<string | null | undefined>): void {
  if (!browserNativePort()) return;
  if (!on) {
    postBrowserNative({ op: "bye" });
    return;
  }
  active = true;
  let done = false;
  const send = (spec: string | null | undefined) => {
    if (done) return;
    done = true;
    postBrowserNative({ op: "hello", v: BROWSER_PROTOCOL_VERSION, keys: helloKeys(spec) });
    helloSent = true;
    const waiting = Array.from(helloWaiters);
    helloWaiters.clear();
    for (const fn of waiting) fn();
  };
  const timer = setTimeout(() => send(null), HELLO_WAIT_MS);
  readSearchSpec().then(
    (spec) => {
      clearTimeout(timer);
      send(spec);
    },
    () => {
      clearTimeout(timer);
      send(null);
    },
  );
}

/** Test seam. */
export function resetBrowserTabsForTests(): void {
  active = false;
  helloSent = false;
  helloWaiters.clear();
}
