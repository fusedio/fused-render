// BROWSER TABS, THE HOST'S CONTROLLER (SPEC §58): the one place a window's web
// views are kept in step with its tabs. The `/browser` page in each tab frame
// attaches a port (workspace-bridge `BrowserPort`); this keeps them by view id,
// and runs one animation-frame loop that tells native the whole desired state
// — every view (the one on screen first), the shown one's slot in host px and
// the holes the app's own UI needs over it (occluders.ts) — posted only when
// it changed. The loop runs only while a browser tab is the shown tab; any
// other time it stops after one sync, and is woken by what can change that
// (a page attaching or going, a command, native's events, `poke`). Native's events come back here and go to their page, or open
// and close tabs through the host's own paths.
//
// No React: WorkspaceHost makes one, hands it accessors onto its strip and
// frames, and registers it as the bridge's `browser` — only where the feature
// is on (platform/lib/browser-native `browserTabsActive`).
import {
  browserHelloSent,
  isProfileId,
  isViewId,
  postBrowserNative,
  keyEventInitOfCombo,
  whenBrowserHelloSent,
  type BrowserCommand,
  type BrowserNativeEvent,
  type BrowserSyncView,
  SITE_PERMISSION_KINDS,
} from "@platform/lib/browser-native";
import { chromePagesLeft, chromeStreamAt, keepLeftFor, type ChromeStreamAt } from "@platform/lib/browser-chrome";
import { BROWSER_PROFILES_NATIVE_EVENT, type BrowserPort, type WorkspaceBrowserApi } from "@platform/lib/workspace-bridge";
import { isMod } from "@platform/lib/platform";
import { defaultProfileId, lastUsedProfileId, noteProfileUsed, removeProfile } from "@platform/lib/browser-profiles";
import { adoptIdOf, BROWSER_PAGE, browserPageUrl, chatOf, driveShown, holeTuple, isProfileMenuKey, isWebUrl, rectTuple, sameBrowserPage, slotInHost, tabProfile, type CaptureMark, type DriveMark, type ListenMark, type Rect, profileOf, webUrlOf } from "./browser-lib";
import { ScanScheduler, scanOcclusion } from "./occluders";
import { clearListenLive, setCallNotes, setListenLive } from "./listen-live";
import { historyPageUrl, historyProfileOf, isHistoryKey } from "./history-lib";

/** What the controller reads off the host (WorkspaceHost). */
/** The chat a tab frame's address carries (`chat=`), or null. */
function frameChat(iframe: HTMLIFrameElement): string | null {
  try {
    const href = iframe.contentWindow?.location.href;
    return href ? chatOf(href) : null;
  } catch {
    return null;
  }
}

export interface BrowserHostAccess {
  /** Every mounted tab frame, by tab id. */
  frames(): Iterable<[string, HTMLIFrameElement]>;
  /** The shown tab's id. */
  activeTab(): string;
  /** Is this frame drawn (not a hidden tab's)? */
  frameShown(frame: HTMLIFrameElement): boolean;
  /** Every tab's id and url, in strip order. */
  tabs(): { id: string; url: string }[];
  /** Show tab `id` (one history step). */
  showTab(id: string): void;
  /** A new tab at the end on `url`, shown (one history step). */
  appendTab(url: string): void;
  /** Close tab `id` by the host's own close path. */
  closeTab(id: string): void;
  /** Open an app page as the host opens any (the tab already on it, else a
   *  new one; one history step). */
  openPage(url: string): void;
  /** The tabs the chat drives changed (`drivenTabs`, D1745), a tab's Listen
   *  switch (`listeningTabs`, D1781), or the tabs that share the screen
   *  (`sharingTabs`, D1785). */
  driveChanged?(): void;
  /** An ended call's summary started for tab `tab` (null: closed) in chat
   *  `chat` (D1792): the host opens the panel on it when the tab is the one
   *  on screen and the panel is closed. */
  callSummary?(tab: string | null, chat: string, shown: boolean): void;
}

interface Attached {
  port: BrowserPort;
  win: Window;
  /** The document that attached it: a frame's WindowProxy outlives its page. */
  doc: Document | null;
  /** The view's url at creation (`sync`'s `url`). */
  url: string | null;
  /** The profile it is made in (`sync`'s `profile`, D1741). */
  profile: string | null;
}

/** Is `url` a browser tab's page? */
function webPageTab(url: string): boolean {
  try {
    return new URL(url, "http://x.invalid").pathname === BROWSER_PAGE;
  } catch {
    return false;
  }
}

function docOf(win: Window): Document | null {
  try {
    return win.document;
  } catch {
    return null;
  }
}

function frameDocOf(iframe: HTMLIFrameElement): Document | null {
  try {
    return iframe.contentDocument;
  } catch {
    return null;
  }
}

/** A plain copy of a page's slot rect (it is made in the frame's realm). */
function readRect(port: BrowserPort): Rect | null {
  const r = port.rect();
  if (!r) return null;
  const out = { x: Number(r.x), y: Number(r.y), width: Number(r.width), height: Number(r.height) };
  return [out.x, out.y, out.width, out.height].every(Number.isFinite) ? out : null;
}

/** May a web view take the keyboard now? Only while the host's document has
 *  it nowhere of its own: on nothing, its body, or the view's own frame. */
export function hostKeyboardFree(active: Element | null, body: Element | null, iframe: Element): boolean {
  return !active || active === body || active === iframe;
}

/**
 * A KEY A WEB VIEW HANDED BACK, AND THE HOST USED (⌘T's menu, the search): the
 * keyboard was taken from that view for what opened, and goes back to it when
 * that closes with the same tab still shown. `id` is the view; `up` says the
 * host's UI has been seen over its page (the scan's `block`: a menu's backdrop,
 * a modal's scrim); `frames` counts the wait for it to come up.
 */
export interface KeyReturn {
  id: string;
  up: boolean;
  frames: number;
}

/** How many frames the host's UI has to come up in before the wait is dropped
 *  (the key opened nothing over the page). */
export const KEY_RETURN_FRAMES = 20;

/**
 * One frame of that wait: `shown` is the view on screen (null: none), `block`
 * whether the host's UI covers its page this frame. `give`: hand the keyboard
 * back to the view now.
 *   - another tab is shown, or the view is off screen → over, nothing given;
 *   - the UI is up → remembered;
 *   - it was up and is gone → the keyboard goes back;
 *   - it never came up in `KEY_RETURN_FRAMES` → over.
 */
export function stepKeyReturn(r: KeyReturn, shown: string | null, block: boolean): { next: KeyReturn | null; give: boolean } {
  if (shown !== r.id) return { next: null, give: false };
  if (block) return { next: r.up ? r : { ...r, up: true }, give: false };
  if (r.up) return { next: null, give: true };
  return r.frames + 1 > KEY_RETURN_FRAMES ? { next: null, give: false } : { next: { ...r, frames: r.frames + 1 }, give: false };
}

/** Is the host's keyboard somewhere the reader types (a field of the shell
 *  they went to meanwhile)? A web view never takes it from there. */
export function typingIn(active: Element | null): boolean {
  if (!active) return false;
  const tag = active.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (active as HTMLElement).isContentEditable === true;
}

/** How many popups that closed before their page attached are remembered. */
export const CLOSED_EARLY_MAX = 16;

export class BrowserHostController implements WorkspaceBrowserApi {
  private ports = new Map<string, Attached>();
  private raf = 0;
  private waitingHello = false;
  private last = "";
  private disposed = false;
  private readonly keyHandler: (e: KeyboardEvent) => void;
  private readonly pageHide: () => void;
  private readonly pageShow: (e: PageTransitionEvent) => void;
  // A forwarded key is being pressed on this document (`onKey`), and the wait
  // that follows one the host used (`KeyReturn`). While either stands, a
  // page's own `focus` request is not passed on: the frame's window hears
  // `focus` as the shell takes the keyboard, and its page would hand it
  // straight back to the web view — closing the menu that just opened.
  private pressing = false;
  private keyReturn: KeyReturn | null = null;
  // Set by this document's ⌘L (`keyHandler`): the press was the address
  // field's, and nothing waits on it.
  private addressTaken = false;
  // Views native closed while no page held them (a sign-in popup that
  // closed itself before its tab's page attached): that page, when it
  // attaches, closes its tab instead. Oldest first, bounded.
  private closedEarly = new Set<string>();
  // Web pages that opened a new-tab link this animation frame: one tab per
  // view per frame (native rate-limits too; this is the second net).
  private openedFrom = new Set<string>();
  private openRaf = 0;
  private readonly scans = new ScanScheduler(document);
  // Native's hello said whether it keeps profiles apart (D1741); null until
  // it has, or from an older native.
  private nativeProfiles: boolean | null = null;
  private nativePick = false;
  private helloHeard = false;

  /** Views the chat's browser tools drove, and by which chat (native's
   *  `drive`, D1745); a mark that is off and whose chat's turn ended goes. */
  private readonly driven = new Map<string, DriveMark>();
  /** Views whose Listen switch is not off, by view id (D1781): native's
   *  `listen` events; gone with an `off` or the view's close. */
  private readonly listening = new Map<string, ListenMark>();
  /** Ended calls whose summary the panel was opened on (once each, D1792). */
  private readonly summaryOpened = new Set<string>();
  /** Views whose page shares the screen now (native's `share`, D1785). */
  private readonly sharing = new Set<string>();
  /** Views whose page uses the camera or microphone now (native's
   *  `capture`, D1788); a view using neither is not here. */
  private readonly capturing = new Map<string, CaptureMark>();

  constructor(private readonly host: BrowserHostAccess) {
    // ⌘L (Ctrl+L off a Mac) pressed in the host's own document — or handed
    // back by a web view that had the keyboard (`onKey`) — puts the keyboard
    // in the shown browser tab's address field. Any other tab: not ours.
    this.keyHandler = (e) => {
      // ⌘⇧M: the shown browser tab's profile menu (D1741). What it opens is
      // a menu over the page, so a key handed back waits for it as for ⌘T's.
      if (isProfileMenuKey(e, isMod(e))) {
        const shown = this.shownPort();
        if (!shown?.port.openProfiles) return;
        try {
          shown.port.openProfiles();
        } catch {
          this.drop(shown.port.id);
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      // ⌘Y: the shown browser tab's profile's History page (D1743), a tab of
      // its own — the web view gives the keyboard back to the host for it.
      if (isHistoryKey(e, isMod(e))) {
        const shown = this.shownPort();
        const profile = shown?.port.profile ?? null;
        if (!shown || !isProfileId(profile)) return;
        this.host.openPage(historyPageUrl(profile));
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      // By physical key too: ⌘L is ⌘L on a layout whose L types another letter.
      if (e.isComposing || e.repeat || e.shiftKey || e.altKey || !isMod(e) || (e.code !== "KeyL" && e.key.toLowerCase() !== "l")) return;
      const shown = this.shownPort();
      if (!shown) return;
      try {
        shown.port.focusAddress();
      } catch {
        this.drop(shown.port.id);
        return;
      }
      this.addressTaken = true;
      e.preventDefault();
      e.stopPropagation();
    };
    document.addEventListener("keydown", this.keyHandler, true);
    // THIS DOCUMENT GOING AWAY (the window reloads): its views would float
    // over whatever loads next until that document says hello. Hidden here,
    // where the leaving is certain — native cannot tell a navigation that
    // replaces this document from one that does not (a download, a leave the
    // reader cancelled). A document brought back says the whole state again.
    this.pageHide = () => {
      if (!browserHelloSent() || this.ports.size === 0) return;
      const views = Array.from(this.ports.keys(), (id): BrowserSyncView => ({ id, url: null, rect: null, holes: [], block: false, dim: null }));
      postBrowserNative({ op: "sync", dpr: window.devicePixelRatio || 1, views });
      this.last = "";
    };
    this.pageShow = (e) => {
      if (!e.persisted) return;
      this.last = "";
      this.schedule();
    };
    window.addEventListener("pagehide", this.pageHide);
    window.addEventListener("pageshow", this.pageShow);
  }

  /** Unmounted host: every view goes, the loop and the key stop. */
  dispose(): void {
    this.disposed = true;
    document.removeEventListener("keydown", this.keyHandler, true);
    window.removeEventListener("pagehide", this.pageHide);
    window.removeEventListener("pageshow", this.pageShow);
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    if (this.openRaf) cancelAnimationFrame(this.openRaf);
    this.openRaf = 0;
    this.scans.unwatch();
    this.ports.clear();
    if (browserHelloSent()) postBrowserNative({ op: "sync", dpr: window.devicePixelRatio || 1, views: [] });
    this.last = "";
  }

  // ---- the bridge's `browser` ----------------------------------------------

  attach(win: Window, port: BrowserPort): void {
    if (this.disposed || !port || !isViewId(port.id)) return;
    if (this.closedEarly.delete(port.id)) {
      // Its popup closed before this page was here: the tab goes, and the
      // view (gone in native) is never shown again.
      const tab = this.frameOf({ port, win, doc: docOf(win), url: null, profile: null })?.tab;
      if (tab) this.host.closeTab(tab);
      return;
    }
    const url = typeof port.url === "string" && isWebUrl(port.url) ? port.url : null;
    const profile = isProfileId(port.profile) ? port.profile : null;
    this.ports.set(port.id, { port, win, doc: docOf(win), url, profile });
    // A page that comes while its view is driven wears the mark at once.
    const mark = this.driven.get(port.id);
    if (mark) this.deliver(port.id, { type: "drive", id: port.id, ...mark });
    const heard = this.listening.get(port.id);
    if (heard) this.deliver(port.id, { type: "listen", id: port.id, ...heard });
    const using = this.capturing.get(port.id);
    if (using) this.deliver(port.id, { type: "capture", id: port.id, ...using });
    this.schedule();
  }

  /** The tabs that wear the drive mark (D1745), given the chats in their
   *  turn now: a mark that is off and whose chat is no longer running goes. */
  drivenTabs(running: ReadonlySet<string> = new Set()): Set<string> {
    const out = new Set<string>();
    for (const [id, mark] of Array.from(this.driven)) {
      if (!driveShown(mark, running)) {
        this.driven.delete(id);
        continue;
      }
      const tab = this.tabOf(id);
      if (tab) out.add(tab);
    }
    return out;
  }

  /** The tabs whose Listen switch is on (or starting, or showing its error),
   *  by tab id (D1781), each with its view's id (the live view's key, D1786). */
  listeningTabs(): Map<string, ListenMark & { view: string }> {
    const out = new Map<string, ListenMark & { view: string }>();
    for (const [id, mark] of Array.from(this.listening)) {
      const tab = this.tabOf(id);
      if (tab) out.set(tab, { ...mark, view: id });
    }
    return out;
  }

  /** The tabs whose page shares the screen (D1785). */
  sharingTabs(): Set<string> {
    const out = new Set<string>();
    for (const id of Array.from(this.sharing)) {
      const tab = this.tabOf(id);
      if (tab) out.add(tab);
    }
    return out;
  }

  /** The tabs whose page uses the camera and/or microphone now (D1788). */
  capturingTabs(): Map<string, CaptureMark> {
    const out = new Map<string, CaptureMark>();
    for (const [id, mark] of Array.from(this.capturing)) {
      const tab = this.tabOf(id);
      if (tab) out.set(tab, mark);
    }
    return out;
  }

  private setCapturing(id: string, mark: CaptureMark | null): void {
    const was = this.capturing.get(id);
    const on = !!mark && (mark.camera || mark.microphone);
    if (!on && !was) return;
    if (on && was && was.camera === mark.camera && was.microphone === mark.microphone) return;
    if (on) this.capturing.set(id, { camera: mark.camera, microphone: mark.microphone });
    else this.capturing.delete(id);
    this.host.driveChanged?.();
  }

  /** Turn off the Listen switch of tab `tab` (the panel's row, D1781). */
  stopListening(tab: string): void {
    for (const id of Array.from(this.listening.keys())) {
      if (this.tabOf(id) === tab) postBrowserNative({ op: "listen", id, on: false });
    }
  }

  private setListening(id: string, mark: ListenMark | null): void {
    if (!mark || mark.state === "error") clearListenLive(id);
    if (!mark && !this.listening.has(id)) return;
    if (mark) this.listening.set(id, mark);
    else this.listening.delete(id);
    this.host.driveChanged?.();
  }

  private setSharing(id: string, on: boolean): void {
    if (this.sharing.has(id) === on) return;
    if (on) this.sharing.add(id);
    else this.sharing.delete(id);
    this.host.driveChanged?.();
  }

  private setDriven(id: string, mark: DriveMark | null): void {
    const was = this.driven.get(id);
    if (!mark && !was) return;
    if (mark && was && was.on === mark.on && was.chat === mark.chat) return;
    if (mark) this.driven.set(id, { on: mark.on, chat: mark.chat ?? was?.chat ?? null });
    else this.driven.delete(id);
    this.host.driveChanged?.();
  }

  detach(win: Window, id: string): void {
    const at = this.ports.get(id);
    if (!at || at.win !== win) return;
    this.drop(id);
  }

  send(id: string, cmd: BrowserCommand): void {
    if (!this.ports.has(id) || !cmd) return;
    this.schedule();
    switch (cmd.op) {
      case "nav":
        if (cmd.do === "load") {
          const url = String(cmd.url);
          if (isWebUrl(url)) postBrowserNative({ op: "nav", id, do: "load", url });
        } else if (["back", "forward", "reload", "stop", "zoom_in", "zoom_out"].includes(cmd.do)) {
          postBrowserNative({ op: "nav", id, do: cmd.do });
        }
        return;
      case "focus":
        // Not while a forwarded key is being pressed or what it opened is
        // awaited (`keyReturn`), and not while something of the host's has
        // the keyboard (a menu, the search, a dialog): the web view takes it
        // back only from its own frame, or from nowhere.
        if (this.pressing || this.keyReturn) return;
        if (this.mayGiveKeyboard(id)) postBrowserNative({ op: "focus", id });
        return;
      case "devtools":
        postBrowserNative({ op: "devtools", id });
        return;
      case "shot":
        if (Number.isInteger(cmd.n) && cmd.n >= 0) postBrowserNative({ op: "shot", id, n: cmd.n });
        return;
      case "pick":
        if (Number.isInteger(cmd.n) && cmd.n >= 0 && [cmd.x, cmd.y, cmd.w].every(Number.isFinite) && cmd.w > 0) {
          postBrowserNative({ op: "pick", id, n: cmd.n, x: cmd.x, y: cmd.y, w: cmd.w });
        }
        return;
      case "listen":
        postBrowserNative({ op: "listen", id, on: cmd.on === true });
        return;
      case "perm":
        if (cmd.do === "set") {
          if (SITE_PERMISSION_KINDS.includes(cmd.kind) && ["allow", "ask", "block"].includes(cmd.state)) {
            postBrowserNative({ op: "perm", id, do: "set", kind: cmd.kind, state: cmd.state });
          }
        } else if (cmd.do === "get" || cmd.do === "reset") {
          postBrowserNative({ op: "perm", id, do: cmd.do });
        }
        return;
    }
  }

  /** A web page as a tab: the tab already on exactly that url IN THAT
   *  PROFILE is shown, else a new one opens at the end (D1741). `profile`:
   *  the one asked for (a web page's link: its own); none, the last used. */
  open(url: string, opts?: { profile?: string | null; fresh?: boolean }): void {
    if (this.disposed || !isWebUrl(String(url))) return;
    // Canonical, as a tab's own address reads back (`webUrlOf`): the same
    // link pressed twice finds the tab it opened.
    const u = new URL(String(url)).href;
    const asked = opts?.profile;
    const profile = isProfileId(asked) ? asked : lastUsedProfileId();
    const page = browserPageUrl(u, { profile });
    const def = defaultProfileId();
    // `fresh` (the chat's own tab, D1745): never a tab already on that page.
    const hit = opts?.fresh ? undefined : this.host.tabs().find((t) => sameBrowserPage(t.url, page, def));
    if (hit) this.host.showTab(hit.id);
    else this.host.appendTab(page);
    noteProfileUsed(profile);
  }

  profilesNative(): boolean | null {
    return this.nativeProfiles;
  }

  stream(id: string): ChromeStreamAt | null | undefined {
    return chromeStreamAt(id);
  }

  pickNative(): boolean {
    return this.nativePick;
  }

  /** A profile was deleted (D1741): its tabs in this window close. */
  closeProfileTabs(profile: string, defaultId: string | null): void {
    if (this.disposed || !isProfileId(profile)) return;
    const ids = this.host
      .tabs()
      .filter((t) => webPageTab(t.url) && tabProfile(t.url, defaultId) === profile)
      .map((t) => t.id);
    for (const id of ids) this.host.closeTab(id);
  }

  /** Delete `profile` (D1741): its tabs close FIRST — the engine lets go of
   *  its store only once no view of it is left — then the server deletes
   *  it. Run here, in the window's own document: the page that asked may be
   *  one of those tabs, and its request would close with it. */
  deleteProfile(profile: string, defaultId: string | null): Promise<void> {
    this.closeProfileTabs(profile, defaultId);
    // …and its History tab (`/browser-history?profile=<id>`, D1743), which
    // would only say the profile was deleted.
    if (!this.disposed && isProfileId(profile)) {
      const ids = this.host
        .tabs()
        .filter((t) => historyProfileOf(t.url) === profile)
        .map((t) => t.id);
      for (const id of ids) this.host.closeTab(id);
    }
    return removeProfile(profile);
  }

  /** The window's tabs as they stand (WorkspaceHost, after each render): the
   *  streamed pages a reload left for tabs not drawn yet end with those tabs
   *  (BT-38). Nothing where tabs are native. */
  tabsStand(): void {
    if (this.disposed || !chromePagesLeft()) return;
    const views = new Map(Array.from(this.ports.keys(), (id) => [this.tabOf(id), id]));
    keepLeftFor(
      this.host
        .tabs()
        .filter((t) => webPageTab(t.url))
        .map((t) => ({ view: views.get(t.id) ?? null, url: webUrlOf(t.url), profile: profileOf(t.url) })),
    );
  }

  /** The shown tab may have changed (WorkspaceHost `activate`): sync on the
   *  next frame, and keep the loop running if a browser tab is now shown. */
  poke(): void {
    this.schedule();
  }

  external(url: string): void {
    const u = String(url);
    if (isWebUrl(u)) postBrowserNative({ op: "external", url: u });
  }

  // ---- native's events ------------------------------------------------------

  onNative(e: BrowserNativeEvent): void {
    if (this.disposed) return;
    this.schedule();
    switch (e.type) {
      case "hello":
        // Native starts over from what it is told next: the whole state
        // again. A document asks once, so a later hello only says its
        // capabilities anew (D1810): the views stand.
        if (!this.helloHeard) {
          this.helloHeard = true;
          this.last = "";
          this.closedEarly.clear();
        }
        // …and says whether it keeps profiles apart: every page hears it.
        this.nativeProfiles = e.profiles;
        this.nativePick = e.pick;
        for (const at of this.ports.values()) {
          try {
            at.win.dispatchEvent(new (at.win as Window & typeof globalThis).Event(BROWSER_PROFILES_NATIVE_EVENT));
          } catch {
            /* that page is gone */
          }
        }
        return;
      case "open":
        // A popup native already made (a live opener) is that view's own new
        // tab — on no url yet when it opened blank (a sign-in window sets its
        // own location next); a web page's new-tab link always a new tab; a
        // link from the app itself by the open rule above.
        // Each in the opener's profile (D1741): the one native names, else
        // the opening view's own.
        if (e.view) {
          const profile = e.profile ?? (e.from ? (this.ports.get(e.from)?.profile ?? null) : null);
          this.host.appendTab(browserPageUrl(isWebUrl(e.url) ? e.url : null, { adopt: e.view, profile }));
        } else if (!isWebUrl(e.url)) return;
        else if (e.from) this.openFrom(e.from, e.url, e.profile);
        else this.open(e.url, { profile: e.profile, fresh: e.fresh });
        return;
      case "key":
        this.onKey(e.n, e.combo);
        return;
      case "drive":
        this.setDriven(e.id, { on: e.on, chat: e.chat });
        this.deliver(e.id, e);
        return;
      case "share":
        this.setSharing(e.id, e.on);
        return;
      case "capture":
        this.setCapturing(e.id, { camera: e.camera, microphone: e.microphone });
        this.deliver(e.id, e);
        return;
      case "show": {
        const tab = this.tabOf(e.id);
        if (tab) this.host.showTab(tab);
        return;
      }
      case "listen":
        this.setListening(e.id, e.state === "off" ? null : { state: e.state, detail: e.detail, site: e.site });
        this.deliver(e.id, e);
        return;
      case "listen-live":
        // Only the panel's live view reads these, from its own store: the
        // host does not re-render 4 times a second (D1786).
        if (this.listening.has(e.id)) {
          const { type: _t, id: _id, ...pic } = e;
          setListenLive(e.id, pic);
        }
        return;
      case "call-notes":
        // The panel's live view keeps the ended call's line (D1792).
        setCallNotes({ view: e.id, site: e.site, state: e.state, path: e.path, transcript: e.transcript, chat: e.chat });
        if (e.state === "summarising" && e.chat && !this.summaryOpened.has(e.path)) {
          this.summaryOpened.add(e.path);
          this.host.callSummary?.(this.tabOf(e.id) ?? null, e.chat, e.shown);
        }
        return;
      case "close": {
        this.setDriven(e.id, null);
        this.setListening(e.id, null);
        this.setSharing(e.id, false);
        this.setCapturing(e.id, null);
        // No page holds the view yet (a popup that closed itself within
        // moments): its tab is the one still naming it to adopt — or, not
        // appended yet either, the one whose page attaches it later.
        const tab = this.tabOf(e.id) ?? this.adoptingTab(e.id);
        this.deliver(e.id, e);
        if (tab) this.host.closeTab(tab);
        else if (!this.ports.has(e.id)) this.rememberClosed(e.id);
        return;
      }
      default:
        this.deliver(e.id, e);
    }
  }

  /** A web page's new-tab link: a new tab in the page's profile, at most
   *  one per view per frame. */
  private openFrom(from: string, url: string, profile: string | null = null): void {
    if (this.openedFrom.has(from)) return;
    this.openedFrom.add(from);
    if (!this.openRaf) {
      this.openRaf = requestAnimationFrame(() => {
        this.openRaf = 0;
        this.openedFrom.clear();
      });
    }
    this.host.appendTab(browserPageUrl(url, { profile: profile ?? this.ports.get(from)?.profile ?? null }));
  }

  /** The tab whose url still asks its page to adopt view `id`. */
  private adoptingTab(id: string): string | null {
    return this.host.tabs().find((t) => adoptIdOf(t.url) === id)?.id ?? null;
  }

  private rememberClosed(id: string): void {
    this.closedEarly.delete(id);
    this.closedEarly.add(id);
    for (const old of this.closedEarly) {
      if (this.closedEarly.size <= CLOSED_EARLY_MAX) break;
      this.closedEarly.delete(old);
    }
  }

  /** A key a web view handed back: pressed again, synthetically, on this
   *  document, where ⌘T / ⌘W / the search / ⌘L take it as a real press. One
   *  the host used takes the keyboard into this document for what opened (a
   *  menu, the search), and the view it was taken from gets it back when
   *  that closes with its tab still shown (`KeyReturn`, read by `tick`) —
   *  whatever element the host's own focus return lands on. */
  private onKey(n: number, combo: string): void {
    const init = keyEventInitOfCombo(combo);
    const from = this.shownPort()?.port.id ?? null;
    let handled = false;
    this.addressTaken = false;
    if (init) {
      const ev = new KeyboardEvent("keydown", init);
      this.pressing = true;
      try {
        document.dispatchEvent(ev);
      } finally {
        this.pressing = false;
      }
      handled = ev.defaultPrevented;
    }
    if (handled) {
      postBrowserNative({ op: "focus", id: null });
      // ⌘L went to the tab's own address field: nothing to give back.
      this.keyReturn = from !== null && !this.addressTaken ? { id: from, up: false, frames: 0 } : null;
      this.schedule();
    }
    postBrowserNative({ op: "key", n, handled });
  }

  private mayGiveKeyboard(id: string): boolean {
    const at = this.ports.get(id);
    const f = at ? this.frameOf(at) : null;
    return !!f && hostKeyboardFree(document.activeElement, document.body, f.iframe);
  }

  private deliver(id: string, e: BrowserNativeEvent): void {
    const at = this.ports.get(id);
    if (!at) return;
    try {
      at.port.onEvent(e);
    } catch {
      this.drop(id);
    }
  }

  // ---- the loop -------------------------------------------------------------

  private drop(id: string): void {
    if (!this.ports.delete(id)) return;
    this.setDriven(id, null);
    // The next frame tells native the view is gone.
    this.schedule();
  }

  private schedule(): void {
    if (this.raf || this.disposed) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      if (this.tick()) this.schedule();
    });
  }

  /** The frame attached port `at` lives in, or null when it is gone (its tab
   *  closed, or the frame holds another document now). */
  private frameOf(at: Attached): { tab: string; iframe: HTMLIFrameElement } | null {
    for (const [tab, iframe] of this.host.frames()) {
      if (iframe.contentWindow !== at.win) continue;
      if (!iframe.isConnected || docOf(at.win) !== at.doc) return null;
      return { tab, iframe };
    }
    return null;
  }

  private tabOf(id: string): string | null {
    const at = this.ports.get(id);
    return at ? (this.frameOf(at)?.tab ?? null) : null;
  }

  /** The shown tab's port, when the shown tab is a browser tab. */
  private shownPort(): Attached | null {
    const active = this.host.activeTab();
    for (const at of this.ports.values()) {
      const f = this.frameOf(at);
      if (f && f.tab === active && this.host.frameShown(f.iframe)) return at;
    }
    return null;
  }

  /** One frame's sync. True while the loop must go on: a browser tab is
   *  the shown tab. False otherwise (or before the hello), until woken. */
  private tick(): boolean {
    if (this.disposed) return false;
    // Nothing before the hello: it would close what this sync makes.
    if (!browserHelloSent()) {
      if (!this.waitingHello) {
        this.waitingHello = true;
        whenBrowserHelloSent(() => {
          this.waitingHello = false;
          this.schedule();
        });
      }
      return false;
    }
    const active = this.host.activeTab();
    const others: BrowserSyncView[] = [];
    let onScreen: BrowserSyncView | null = null;
    // The view on screen this frame, and whether the host's UI covers it.
    let shown: string | null = null;
    let blocked = false;
    // Is the shown tab a browser tab? Read off the active tab alone, not the
    // frame's style: that follows `activate` only once React has rendered,
    // which can come after this frame — the loop must not stop meanwhile.
    // A page showing an error (no rect) counts: its rect comes back.
    let browserShown = false;
    // The shown browser tab's view, covered or not (the chat's browser
    // tools act on it, D1745).
    let front: string | null = null;
    for (const [id, at] of Array.from(this.ports)) {
      const f = this.frameOf(at);
      if (!f) {
        this.ports.delete(id);
        continue;
      }
      let slot: Rect | null;
      try {
        slot = readRect(at.port);
      } catch {
        this.ports.delete(id);
        continue;
      }
      const view: BrowserSyncView = { id, url: at.url, rect: null, holes: [], block: false, dim: null };
      // Read by native only as it makes the view (D1741).
      if (at.profile) view.profile = at.profile;
      // The chat the tab carries: its browser tools act here (D1745).
      const chat = frameChat(f.iframe);
      if (chat) view.chat = chat;
      if (f.tab === active) {
        browserShown = true;
        front = id;
        this.scans.watch(frameDocOf(f.iframe));
        // The browser tab on screen: its profile is the last used (D1741;
        // a no-op while it already is).
        if (at.profile) noteProfileUsed(at.profile);
      }
      const rect = f.tab === active && this.host.frameShown(f.iframe) && slot ? this.hostRect(f.iframe, slot) : null;
      if (rect) {
        const iframe = f.iframe;
        const origin = rect.origin;
        const key = id + " " + rectTuple(rect.box).join(",") + " " + origin.x + "," + origin.y;
        const occ = this.scans.next(key, () => {
          let slotEl: Element | null = null;
          try {
            slotEl = iframe.contentDocument?.querySelector(".browser-slot") ?? null;
          } catch {
            slotEl = null;
          }
          return scanOcclusion({ doc: document, iframe, slot: rect.box, frameOrigin: origin, slotEl });
        });
        view.rect = rectTuple(rect.box);
        view.holes = occ.holes.map(holeTuple);
        view.block = occ.block;
        view.dim = occ.dim;
        shown = id;
        blocked = occ.block;
        onScreen = view;
      } else {
        others.push(view);
      }
    }
    if (!browserShown) this.scans.unwatch();
    // The view on screen first: native makes views in this order, and caps
    // how many it keeps.
    const views = onScreen ? [onScreen, ...others] : others;
    const msg = { op: "sync" as const, dpr: window.devicePixelRatio || 1, views, front };
    const json = JSON.stringify(msg);
    if (json !== this.last && postBrowserNative(msg)) this.last = json;
    // After the sync, so native knows the page is uncovered before it is
    // given the keyboard.
    if (this.keyReturn) {
      const { next, give } = stepKeyReturn(this.keyReturn, shown, blocked);
      const id = this.keyReturn.id;
      this.keyReturn = next;
      if (give && !typingIn(document.activeElement)) postBrowserNative({ op: "focus", id });
    }
    // A sync native did not take (the post failed) is still owed: the loop
    // goes on until it lands, even with no browser tab shown — or a view
    // could stay over the tab the reader switched to.
    return browserShown || json !== this.last;
  }

  /** A page's slot (`slot`, its own viewport px) in host px, cut to its
   *  frame's client box and the frames' container (`slotInHost`); null when
   *  less than a pixel of it is left. */
  private hostRect(iframe: HTMLIFrameElement, slot: Rect): { box: Rect; origin: { x: number; y: number } } | null {
    if (slot.width < 1 || slot.height < 1) return null;
    const fr = iframe.getBoundingClientRect();
    const origin = { x: fr.left + iframe.clientLeft, y: fr.top + iframe.clientTop };
    const bounds: Rect[] = [{ x: origin.x, y: origin.y, width: iframe.clientWidth, height: iframe.clientHeight }];
    const holder = iframe.parentElement?.getBoundingClientRect();
    if (holder) bounds.push({ x: holder.left, y: holder.top, width: holder.width, height: holder.height });
    const box = slotInHost(slot, origin, bounds);
    return box && box.width >= 1 && box.height >= 1 ? { box, origin } : null;
  }
}
