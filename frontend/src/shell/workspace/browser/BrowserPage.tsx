// A BROWSER TAB'S PAGE (SPEC §58): `/browser?url=<web url>` in a tab frame. It
// draws the bar every tab's page draws (Back, Forward, Reload / Stop, the
// address field, "Open in default browser") and a SLOT under it, which the
// native side covers with a real web view. The page never talks to native
// itself: it hands the host a port (workspace-bridge `BrowserPort`) and asks
// for everything through `browser`. Where no native view can cover the slot
// and the server runs a Chrome for it, the page is streamed INTO the slot
// (ChromeStream, D1812). Where neither exists — the flag off, no Chrome — the
// page says the page cannot be shown in a tab here, and offers the url outside.
//
// The slot's own content shows only while no view covers it: a blank tab's
// empty page, a failed load, a crashed page, or that notice. In those states
// the page reports no rect, so the view is hidden.
//
// THE STAND-IN (BT-13, D1708): a same-origin frame under the view, marked
// for the panel chat's page tools. Screenshot takes the screen under its box —
// the live view. A comment round needs clicks in a document of the app's, so
// while one is on the view's picture is painted in the stand-in and the view
// hidden; it comes back when the round ends.
//
// Its address follows the view (`history.replaceState` on each `state` on a
// web url), so the host's `_tabs` and a reload bring the tab back where it
// was. The field follows it on ANY url (`fieldAddress`): it never names a
// site the view has left.
//
// THE FIELD'S SUGGESTIONS (BT-14, D1740; Omnibox): while the field has the
// keyboard, a list under the bar — history, open tabs, the desk, files — and
// an inline fill. Enter acts on its selected row, row 1 by default. Only with
// the host's browser api: without it the field is exactly as before. Each web
// page that finishes loading here is recorded for it (`recordVisit`).
//
// THE START PAGE (D1740): a new tab from any door is `startPageUrl` — Google,
// marked `start=1`. It opens with the field focused, its whole address
// selected, the list down and the page loading underneath; that automatic
// first load (redirects included) is no visit. The mark goes at the first
// navigation the reader makes; a reload or a restore still carrying it is a
// start page again. A tab that mounts BLANK (no `url`) becomes one too — but
// an adopted popup, which opened blank to set its own location, stays blank.
//
// THE FIELD'S CLICKS, AS CHROME'S (D1740; omnibox_view_views.cc): a click
// while the field does not have the keyboard selects it all on release (a
// drag keeps what it selected), a right-click too; with the keyboard, it is a
// plain text field. "Has the keyboard" is tracked from the field's and the
// window's focus and blur: once the web view took the keyboard the field is
// still the document's active element, so that is no answer.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { ArrowLeft, ArrowRight, ExternalLink, RotateCw, X } from "lucide-react";
import { useDocumentTitle } from "@platform/lib/hooks";
import { isMod } from "@platform/lib/platform";
import { isTabHidden, TAB_VISIBILITY_EVENT } from "@platform/lib/pause-while-hidden";
import { navigateUrl } from "@platform/lib/router";
import { usePanelOpen, useWorkspacePlace, workspaceHost, type BrowserPort, type WorkspaceBrowserApi } from "@platform/lib/workspace-bridge";
import { getBrowserSite } from "@platform/lib/api";
import { profileById, profilesNeedRestart, restartForProfiles, useBrowserProfiles } from "@platform/lib/browser-profiles";
import { displayName } from "@platform/lib/flavor";
import { chromeMissing, NEEDS_CHROME } from "@platform/lib/browser-chrome";
import type { BrowserNativeEvent, BrowserPickedElement } from "@platform/lib/browser-native";
import { useCanvasesFeature } from "@apps/canvases/feature-flag";
import {
  adoptIdOf,
  annLayerRootOf,
  annRoundOn,
  blankStartUrl,
  browserPageUrl,
  chatOf,
  failReason,
  fieldAddress,
  frameFocusTarget,
  hostOf,
  isStartPage,
  isWebUrl,
  keptOf,
  normalizeAddress,
  profileOf,
  sameStartPage,
  STAND_IN_BLANK_CLASS,
  STAND_IN_SRCDOC,
  WEB_SEARCH_PREFIX,
  webUrlOf,
  zoomStepOf,
} from "./browser-lib";
import { recordVisit, type VisitRoute } from "./omnibox-data";
import type { OmniRow } from "./omnibox-lib";
import { useOmnibox, type OmniPick } from "./Omnibox";
// Browser profiles (D1741, BT-15): which profile the view is made in, and the circle.
import { openProfileMenu, ProfileButton, ProfileGone } from "./ProfileButton";
import { useBrowserGates } from "@platform/lib/browser-caps";
import { ListenControl, useListenOffered } from "./ListenControl";
import { originOf, permHintText, rawHostOf, type CaptureMark, type ListenMark } from "./browser-lib";
import { InUseMark, SitePermissionsControl, type SitePerms } from "./SitePermissions";
// Suggestion pills on the page while the panel is closed (D1784, BT-29).
import { PagePills, usePagePillsOn } from "./PagePills";
// Questions from the call and their answers over the page (D1791, BT-34).
import { CallCards, useCallAttention } from "./CallCards";
import { addDismissed, dismissKey, pagePillsAsk, readDismissed } from "./page-pills-lib";
import { notePillClick, useSuggestionPills, type PillTarget } from "@apps/claude/ui/SuggestionPills";
import { useTabProfile } from "./use-tab-profile";
// Where no native view covers the slot, the page is streamed into it (D1812).
import { ChromeStream, type ChromeStreamHandle } from "./ChromeStream";

type Status =
  | { kind: "ok" }
  | { kind: "fail"; url: string; code: number; text: string }
  | { kind: "crash" };

const OK: Status = { kind: "ok" };
const ICON = { size: 16, strokeWidth: 2, "aria-hidden": true } as const;
/** A comment round's picture (D1708): asked again this many times, this far
 *  apart, while native has none (the tab just came back); and kept under the
 *  view this long after the round, until native has the view back on top. */
const SHOT_TRIES = 5;
const SHOT_RETRY_MS = 150;
const PICTURE_HOLD_MS = 400;
/** A `pick` (what element a point of the picture is over, BT-13) unanswered
 *  this long is no element: the round makes a spot. */
// A pick that has not answered by then falls back to a point note (D1763).
const PICK_WAIT_MS = 1500;
/** The picture's window carries the pick function under this name for the
 *  comment layer (apps/claude/ann/types `ANN_PICK_HOOK`). */
const PICK_HOOK = "__fusedPick";
interface PickedBox {
  id: string;
  path: string;
  tag: string;
  text: string;
  rect: { left: number; top: number; width: number; height: number };
}
/** No picture this long after the round began (native silent, too big, the
 *  asks used up): the round goes on over a blank stand-in, so its bar and
 *  clicks are never under the view. */
const SHOT_WAIT_MS = 1500;
/** A load the field sent counts as typed only if it begins within this. */
const TYPED_LOAD_MS = 30_000;

/** The host's browser tabs, when this page is in a tab of a window that has
 *  them (read once: a window is a host, with the feature, for its life). */
function browserApi(): WorkspaceBrowserApi | null {
  try {
    return workspaceHost()?.browser ?? null;
  } catch {
    return null;
  }
}

/** A web address's host with its port (`localhost:3000`): one site each
 *  (contract §1) — only to tell when the site changed; the key is the server's. */
function siteHostOf(url: string | null | undefined): string | null {
  try {
    return url ? new URL(url).host.toLowerCase() || null : null;
  } catch {
    return null;
  }
}

function newViewId(): string {
  return "w" + Math.random().toString(36).slice(2, 10);
}

/** This document's icon link, the shell's until a site's arrives. */
function iconLink(): HTMLLinkElement | null {
  return document.querySelector<HTMLLinkElement>('link[rel~="icon"]');
}

export default function BrowserPage({ home = null }: { home?: string | null }) {
  const api = useMemo(browserApi, []);
  const canvasesOn = useCanvasesFeature();
  // Fixed at mount: the view this page shows, and the url it is made on. A
  // BLANK TAB THE READER LANDS ON (BT-2, D1740: one saved before the start
  // page and restored, reopened, switched to another profile, from a door
  // that still builds a blank address) is the start page, as a new tab is —
  // never an adopted popup, which opened blank and sets its own location
  // (`blankStartUrl`). Only with the host's browser api (the flag on).
  const boot = useMemo(() => {
    const adopted = adoptIdOf(location.href);
    const becomes = api ? blankStartUrl(location.href) : null;
    const at = becomes ?? location.href;
    const url = webUrlOf(at);
    return { id: adopted ?? newViewId(), adopt: adopted !== null, url, start: !!url && adopted === null && isStartPage(at), becomes };
  }, []);
  // …its address says so before anything reads it (the profile's write-in,
  // the attach, the host's `_tabs`): written before the passive effects.
  useLayoutEffect(() => {
    if (boot.becomes) history.replaceState(history.state, "", boot.becomes);
  }, []);

  // `url` is the page's own address (what reload and "Open in default
  // browser" use): web addresses only. `shownAddress` is where the view
  // REALLY is, as it last said — any scheme — and is what the field shows: a
  // page that sends its popup to `about:blank` and draws a sign-in form there
  // must not keep the last site's name in the field (`fieldAddress`).
  const [url, setUrl] = useState<string | null>(boot.url);
  const [shownAddress, setShownAddress] = useState<string | null>(boot.url);
  const [title, setTitle] = useState("");
  // This tab's Listen switch as native last said (D1781); null = off.
  const [heardMark, setHeard] = useState<ListenMark | null>(null);
  // What the page captures now (the engine's count), its site's permissions
  // as native last said, and the remembered-Allow line (D1788).
  const [capture, setCapture] = useState<CaptureMark | null>(null);
  const [sitePerms, setSitePerms] = useState<SitePerms | null>(null);
  const [permHint, setPermHint] = useState<string | null>(null);
  const endPermHint = useCallback(() => setPermHint(null), []);
  const listenOffered = useListenOffered();
  // Hidden, never forgotten, while Listen is not offered: only native ends a
  // session, and a later hello can offer it again with one still on (D1810).
  const heard = listenOffered ? heardMark : null;
  // A control the tab host cannot serve is not drawn (D1810).
  const gates = useBrowserGates();
  // THE PILLS ON THE PAGE (D1784): the panel's state, the page's own full
  // screen, the preference, and this session's dismissed sites.
  const panelOpen = usePanelOpen(!!api);
  const [fullscreen, setFullscreen] = useState(false);
  const pagePillsOn = usePagePillsOn(!!api);
  const [pillsHidden, setPillsHidden] = useState(() => readDismissed(sessionStore()));
  useEffect(() => {
    const sync = () => setPillsHidden(readDismissed(sessionStore()));
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  const [loading, setLoading] = useState(false);
  const [canBack, setCanBack] = useState(false);
  const [canForward, setCanForward] = useState(false);
  const [status, setStatus] = useState<Status>(OK);
  // The address whose page had a video the engine cannot play: the bar's
  // line shows while the tab is still on it.
  const [mediaAt, setMediaAt] = useState<string | null>(null);
  // The site's icon, and the host it belongs to (a hop to another site puts
  // the shell's back until that site's arrives).
  const [icon, setIcon] = useState<{ href: string; host: string | null } | null>(null);
  // What the field holds while it has the keyboard; null at rest (it then
  // shows the view's url).
  const [draft, setDraft] = useState<string | null>(null);
  // The view waits for its profile (D1741): fixed when it is made.
  const tab = useTabProfile(api);
  // THE TAB STANDS ON ITS PROFILE (D1742, BT-16): the rail, the panel's home
  // and the + read this tab's place as the profile's folder — the site's
  // domain file selected in it — and its new task is a chat there. The site's
  // file is the server's answer (the page never computes a site key): asked
  // on each address, and given by each visit.
  const profiles = useBrowserProfiles();
  const profileRow = tab.on && !tab.gone ? profileById(tab.profile, profiles) : null;
  const [site, setSite] = useState<{ host: string | null; path: string } | null>(null);

  // Fixed for the window's life: a native view over the slot, or a stream in
  // it (BT-38). The view is made before its stream opens, and outlives it.
  const streams = useMemo(() => api?.stream?.(boot.id) !== undefined, []);
  const streamRef = useRef<ChromeStreamHandle>(null);

  const slotRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // The web page last recorded as a visit (D1740); the load the field sent
  // (`started` once native said it began), whose finish counts as typed; and
  // the address whose load failed (never a visit).
  const recorded = useRef<{ url: string; title: string } | null>(null);
  const typedLoad = useRef<{ url: string; started: boolean; at: number } | null>(null);
  const failedUrl = useRef<string | null>(null);
  // THE START PAGE (D1740): on until the reader navigates. Its first load
  // settles once (`at`: the address it settled on, after any redirect); a
  // later address the view reports is the reader's navigation.
  const startRef = useRef(boot.start);
  const [startPage, setStartPage] = useState(boot.start);
  const startLoad = useRef<{ loading: boolean; at: string | null }>({ loading: false, at: null });
  // The field's text at rest, for the page's own focus paths (made once).
  const atRestRef = useRef("");
  // The web url the VIEW is on (or loading), as this page last heard or
  // asked: a location naming another one came from a Back / Forward here.
  const viewUrl = useRef<string | null>(boot.url);
  // Is the view on screen (read by the host every frame through `rect`)? An
  // adopted popup is, before it has a web url (it opened blank).
  const shown = !!api && tab.ready && !tab.gone && (!!url || boot.adopt) && status.kind === "ok";
  const shownRef = useRef(shown);
  shownRef.current = shown;
  // The view's picture stands in for it (a comment round is on): native
  // hides the view (`rect` null) and the stand-in takes the pointer.
  const standInRef = useRef<HTMLIFrameElement>(null);
  const [frozen, setFrozen] = useState(false);
  const frozenRef = useRef(false);
  const shotSeq = useRef(0);
  const onShot = useRef<(e: { n: number; data: string | null }) => void>(() => {});
  const pickSeq = useRef(0);
  const onPick = useRef<(e: { n: number; el: BrowserPickedElement | null }) => void>(() => {});
  const iconHostRef = useRef<string | null>(null);
  iconHostRef.current = icon?.host ?? null;

  useDocumentTitle(title.trim() || hostOf(url) || "Browser");

  const send = (cmd: Parameters<WorkspaceBrowserApi["send"]>[1]) => {
    try {
      api?.send(boot.id, cmd);
    } catch {
      /* host gone */
    }
  };
  // The keyboard to the web view — only while it is on screen (never while
  // its picture stands in: native would hand it over on the way back).
  const giveKeyboard = () => {
    if (shownRef.current && !frozenRef.current && !isTabHidden()) send({ op: "focus" });
  };
  // A BLANK TAB — or a start page (D1740) — WANTS ITS FIELD from mount until
  // the reader acts (a press anywhere, a key in the field, the tab hidden):
  // whoever focuses the frame meanwhile (the + menu closing onto it, the web
  // view's first load) gets the field focused again.
  const wantsField = useRef(!!api && (!boot.url || boot.start) && !boot.adopt);
  // A start page hidden before the reader acted: shown again, its field
  // (once: the hiding ends the wait, as for a blank tab).
  const fieldOnShow = useRef(false);
  // THE FIELD HAS THE KEYBOARD, as the reader sees it (Chrome's `HasFocus`):
  // set by its own focus, cleared by its blur and by the window's (the web
  // view taking the keyboard leaves the field the active element). A focus
  // the window's return hands back to it (`refocus`) does not set it: the
  // click that brought the keyboard back is a click from outside.
  const fieldFocus = useRef(false);
  const refocus = useRef(false);
  // The field's text as it lost the keyboard. On the window's return the page
  // may have a new address: that one takes its place and is selected whole, so
  // that typing replaces it (never joins its end).
  const leftWith = useRef<string | null>(null);
  const wholeIfAddress = useRef(false);
  // A press on the field under way, and whether its release selects it all.
  const fieldPress = useRef(false);
  const selectOnRelease = useRef(false);
  // Where the press that may select all landed: a release far from it was a drag.
  const pressAt = useRef<{ x: number; y: number } | null>(null);
  // The field is selected whole after the next render (Esc's revert).
  const selectAllNext = useRef(false);
  // A pointer press under way in this page, and the page focusing its own
  // field: the frame taking the focus then is no hand-back to the view.
  const pressing = useRef(false);
  const addressing = useRef(false);
  const focusAddress = () => {
    addressing.current = true;
    try {
      window.focus();
    } catch {
      /* not ours to focus */
    } finally {
      addressing.current = false;
    }
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
    fieldFocus.current = true;
    // The focus event may come late or never (the window without the
    // system's focus): the suggestions are told now. ⌘L while typing: the
    // text selected, the list down; a blank tab's empty field: its list.
    omni.wake(atRestRef.current);
  };

  // What the tab's address keeps (`keptOf`), with the start mark as it
  // stands now: once the reader navigated it is dropped.
  const kept = () => ({ ...keptOf(location.href), start: startRef.current });
  const follow = (next: string) => {
    if (webUrlOf(location.href) !== next || isStartPage(location.href) !== startRef.current) {
      history.replaceState(history.state, "", browserPageUrl(next, kept()));
    }
  };
  const endStart = () => {
    if (!startRef.current) return;
    startRef.current = false;
    setStartPage(false);
  };

  // A web url the page itself sends the view to: the address follows at once,
  // so a location sync meanwhile never reads as a Back to the old one. The
  // reader's navigation: a start page is one no more (`again`: the start
  // page's own address once more — Try again on its failed load — keeps it).
  const load = (next: string, again = false) => {
    if (!again) endStart();
    viewUrl.current = next;
    setUrl(next);
    setShownAddress(next);
    setStatus(OK);
    follow(next);
    omni.sent();
    send({ op: "nav", do: "load", url: next });
  };

  // Native's events about this view (through the host).
  const onEvent = useRef<(e: BrowserNativeEvent) => void>(() => {});
  onEvent.current = (e) => {
    switch (e.type) {
      case "state": {
        setTitle(e.title);
        setLoading(e.loading);
        setCanBack(e.back);
        setCanForward(e.forward);
        setShownAddress(e.url);
        // Only a web address becomes the page's own (reload, the tab's url).
        if (!isWebUrl(e.url)) return;
        // A new load started somewhere else than the failed one: the error
        // gives way to it.
        if (e.loading && status.kind === "fail" && e.url !== status.url) setStatus(OK);
        if (iconHostRef.current !== null && hostOf(e.url) !== iconHostRef.current) setIcon(null);
        // The tab moved on (another address, or a load began): text the field
        // kept while it had no keyboard goes (D1740).
        if (e.url !== viewUrl.current || (e.loading && !loading)) omni.discard();
        // THE START PAGE'S FIRST LOAD (D1740), redirects included, settles
        // once; another address after that — or one that never was that
        // load's — is the reader's navigation.
        if (startRef.current) {
          const sl = startLoad.current;
          if (sl.at !== null) {
            if (sameStartPage(e.url, sl.at)) sl.at = e.url;
            else endStart();
          } else if (e.loading) sl.loading = true;
          else if (sl.loading || e.url === boot.url) sl.at = e.url;
          else endStart();
        }
        if (e.url !== viewUrl.current) setMediaAt(null);
        // Another site (scheme, host or port): the popover asks again and
        // the remembered-Allow line goes (D1788).
        if (originOf(e.url) !== originOf(viewUrl.current)) {
          setSitePerms(null);
          setPermHint(null);
        }
        viewUrl.current = e.url;
        setUrl(e.url);
        follow(e.url);
        // A start page's automatic load is no visit: nothing counted, no
        // History row, nothing for the suggestions, no chat origin moved.
        if (startRef.current) return;
        // A VISIT for the field's suggestions: once per page that finishes
        // loading here — never one whose load failed — typed when it is the
        // load the field sent (its address, or the first finish after that
        // load began: a redirect); a title arriving later only names it.
        // A sent load native never began is spent after a while.
        if (typedLoad.current && !typedLoad.current.started && Date.now() - typedLoad.current.at > TYPED_LOAD_MS) typedLoad.current = null;
        const sent = typedLoad.current;
        if (e.loading) {
          if (failedUrl.current === e.url) failedUrl.current = null;
          if (sent) sent.started = true;
          return;
        }
        const typed = !!sent && (sent.started || sent.url === e.url);
        // A finish from before the sent load began (the old page) keeps it.
        if (sent && typed) typedLoad.current = null;
        const was = recorded.current;
        if (failedUrl.current === e.url) return;
        // A typed load counts even onto the page already recorded (the
        // server counts every typed visit; only untyped ones are throttled).
        // …through the profile's own route while profiles are on here
        // (D1742): the site's file gains the visit, the attached chat (the
        // tab address's `chat`) its trail and last page.
        const via = tab.on && !tab.gone ? visitRoute(tab.profile, e.url) : null;
        if (was?.url !== e.url || typed) {
          recorded.current = { url: e.url, title: e.title };
          recordVisit({ url: e.url, title: e.title, typed }, via);
        } else if (e.title && e.title !== was.title) {
          was.title = e.title;
          recordVisit({ url: e.url, title: e.title, typed: false, bump: false }, via);
        }
        return;
      }
      case "icon":
        if (isWebUrl(e.href)) setIcon({ href: e.href, host: hostOf(viewUrl.current) });
        return;
      case "media":
        setMediaAt(viewUrl.current);
        return;
      case "fail":
        failedUrl.current = e.url || viewUrl.current;
        typedLoad.current = null;
        setLoading(false);
        setStatus({ kind: "fail", url: e.url || viewUrl.current || "", code: e.code, text: e.text });
        return;
      case "crash":
        setLoading(false);
        setStatus({ kind: "crash" });
        return;
      case "focus":
        streamRef.current?.focus();
        return;
      case "shot":
        onShot.current(e);
        return;
      case "pick":
        onPick.current(e);
        return;
      case "listen":
        setHeard(e.state === "off" ? null : { state: e.state, detail: e.detail, site: e.site });
        return;
      case "capture":
        setCapture(e.camera || e.microphone ? { camera: e.camera, microphone: e.microphone } : null);
        return;
      case "perm-hint":
        if (e.site !== rawHostOf(viewUrl.current)) return;
        setPermHint(permHintText(e.site, e.kinds) || null);
        return;
      case "site-perms":
        // A late answer for the page before this one is dropped.
        if (e.site !== rawHostOf(viewUrl.current)) return;
        setSitePerms({ site: e.site, perms: e.perms, reload: e.reload });
        return;
      case "fullscreen":
        setFullscreen(e.on);
        return;
      case "call-chat":
        // A chat a call started for this tab (D1791/D1792): the tab carries it.
        workspaceHost()?.bindTabChat?.(window, e.chat);
        return;
      default:
        // `close`: the host closes this tab.
        return;
    }
  };

  const visitRoute = (profile: string | null, at: string): VisitRoute => ({
    profile,
    chat: chatOf(location.href),
    done: (ref) => {
      if (ref && siteHostOf(viewUrl.current) === siteHostOf(at)) setSite({ host: siteHostOf(at), path: ref.path });
    },
  });
  const siteProfile = profileRow?.id ?? null;
  // Once per site (a host), not per page: every page of it is one file.
  const urlHost = isWebUrl(url) ? siteHostOf(url) : null;
  const urlNow = useRef(url);
  urlNow.current = url;
  useEffect(() => {
    const at = urlNow.current;
    if (!siteProfile || !urlHost || !at) {
      setSite(null);
      return;
    }
    const host = urlHost;
    let live = true;
    void getBrowserSite(siteProfile, at).then(
      (r) => {
        if (live && r.path) setSite({ host, path: r.path });
        else if (live) setSite(null);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [siteProfile, urlHost]);
  const sitePath = site && site.host === urlHost ? site.path : null;
  useWorkspacePlace(
    profileRow
      ? {
          place: { kind: "folder", dir: profileRow.path, file: sitePath },
          newTask: { target: profileRow.path, waiting: null, on: null },
          fileModes: null,
        }
      : null,
  );

  // ATTACH: the host shows this page's view from now on, and lets go of it
  // when the page goes (unmount, or the document being left).
  useEffect(() => {
    if (!api || !tab.ready || tab.gone) return;
    const port: BrowserPort = {
      id: boot.id,
      url: boot.url,
      adopt: boot.adopt,
      profile: tab.profile,
      openProfiles: () => openProfileMenu(),
      rect: () => {
        const el = slotRef.current;
        if (!shownRef.current || frozenRef.current || !el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.left, y: r.top, width: r.width, height: r.height };
      },
      onEvent: (e) => onEvent.current(e),
      focusAddress: () => focusAddress(),
    };
    const attach = () => {
      try {
        api.attach(window, port);
      } catch {
        /* host gone */
      }
    };
    const detach = () => {
      try {
        api.detach(window, boot.id);
      } catch {
        /* host gone */
      }
    };
    attach();
    // The adopted id is spent: a reload makes a view of its own.
    if (boot.adopt) history.replaceState(history.state, "", browserPageUrl(boot.url, keptOf(location.href)));
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) attach();
    };
    window.addEventListener("pagehide", detach);
    window.addEventListener("pageshow", onShow);
    // A new tab on a page (or an adopted popup): the keyboard to the page. A
    // blank one, or a start page (D1740): to the address field.
    if ((boot.url && !boot.start) || boot.adopt) giveKeyboard();
    else focusAddress();
    return () => {
      window.removeEventListener("pagehide", detach);
      window.removeEventListener("pageshow", onShow);
      detach();
    };
    // Once per mount, once its profile is known (D1741): everything it reads
    // is fixed at mount or read live.
  }, [tab.ready, tab.gone]);

  // A LOCATION THE VIEW IS NOT ON, not from a `state` (Back / Forward over
  // this frame's own entries): the view goes there.
  useEffect(() => {
    if (!api) return;
    const check = () => {
      const want = webUrlOf(location.href);
      if (want && want !== viewUrl.current) load(want);
    };
    window.addEventListener("popstate", check);
    window.addEventListener("fused:urlchange", check);
    return () => {
      window.removeEventListener("popstate", check);
      window.removeEventListener("fused:urlchange", check);
    };
  }, []);

  // SHOWN AGAIN (a tab switch): the keyboard to the page; a blank tab's to
  // its field.
  useEffect(() => {
    if (!api) return;
    const onVisibility = () => {
      if (isTabHidden()) {
        fieldOnShow.current = wantsField.current && startRef.current;
        wantsField.current = false;
        return;
      }
      if (fieldOnShow.current) {
        fieldOnShow.current = false;
        focusAddress();
      } else if (shownRef.current) giveKeyboard();
      else if (!viewUrl.current && !boot.adopt) focusAddress();
    };
    window.addEventListener(TAB_VISIBILITY_EVENT, onVisibility);
    return () => window.removeEventListener(TAB_VISIBILITY_EVENT, onVisibility);
  }, []);

  // THE FRAME TAKES THE FOCUS (the host hands it back after a menu or the
  // search closed, a forwarded key focused the frame, a tab switch): a blank
  // tab's field takes it, else the web view — never over a press on the bar.
  useEffect(() => {
    if (!api) return;
    const onPress = () => {
      pressing.current = true;
      wantsField.current = false;
    };
    const onRelease = () => {
      pressing.current = false;
    };
    const decide = () => {
      const active = document.activeElement;
      const input = inputRef.current;
      const target = frameFocusTarget({
        pressing: pressing.current,
        addressing: addressing.current,
        wantsField: wantsField.current,
        fieldActive: !!input && active === input,
        restActive: !active || active === document.body || active === slotRef.current,
        viewShown: shownRef.current,
      });
      if (target === "field" && input) {
        input.focus();
        input.select();
        fieldFocus.current = true;
        omni.wake(atRestRef.current);
      } else if (target === "view") giveKeyboard();
    };
    const onFocusIn = (e: globalThis.FocusEvent) => {
      if (wantsField.current && e.target !== inputRef.current) decide();
    };
    document.addEventListener("pointerdown", onPress, true);
    window.addEventListener("pointerup", onRelease, true);
    window.addEventListener("pointercancel", onRelease, true);
    window.addEventListener("focus", decide);
    document.addEventListener("focusin", onFocusIn);
    return () => {
      document.removeEventListener("pointerdown", onPress, true);
      window.removeEventListener("pointerup", onRelease, true);
      window.removeEventListener("pointercancel", onRelease, true);
      window.removeEventListener("focus", decide);
      document.removeEventListener("focusin", onFocusIn);
    };
  }, []);

  // ⌘L (Ctrl+L off a Mac) anywhere in this page: the address field.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.isComposing || e.repeat || e.shiftKey || e.altKey || !isMod(e) || (e.code !== "KeyL" && e.key.toLowerCase() !== "l")) return;
      e.preventDefault();
      e.stopPropagation();
      focusAddress();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, []);

  // ⌘+ / ⌘− while this page's own toolbar has the keyboard: the web page's
  // zoom, as in Chrome (with the web page focused, a press the page lets
  // through reaches the View menu's Zoom In / Zoom Out natively).
  const sendRef = useRef(send);
  sendRef.current = send;
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      const step = zoomStepOf(e);
      if (!step) return;
      e.preventDefault();
      e.stopPropagation();
      sendRef.current({ op: "nav", do: step });
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, []);

  // A COMMENT ROUND OVER THE STAND-IN (D1708): a panel chat's bar shows in
  // its document (`annRoundOn`). The view's picture is asked for; once it is
  // painted the view hides, so the round's clicks reach the stand-in. The
  // round over (Done, discard, the chat or the tab gone): the picture goes and
  // the view is back. No picture (an engine without DevTools, one too big, no
  // answer): the view hides anyway over a blank stand-in that says so — the
  // bar and the round's clicks must never be under the view.
  useEffect(() => {
    const frame = standInRef.current;
    if (!api || !shown || !frame) return;
    let doc: Document | null = null;
    let observer: MutationObserver | null = null;
    const watched = new WeakSet<object>();
    let roundOn = false;
    // The `n` of this round's picture; 0 between rounds.
    let asked = 0;
    // Asks left for this round's picture: a view just shown (the tab came
    // back mid-round) has none to give until native has put it back.
    let tries = 0;
    let clearTimer = 0;
    let waitTimer = 0;
    // The `n` whose picture is painted: the blank never goes over it.
    let painted = 0;
    const clearPicture = () => {
      try {
        const body = doc?.body;
        body?.style.removeProperty("background-image");
        body?.style.removeProperty("background-color");
        body?.style.removeProperty("color");
        body?.classList.remove(STAND_IN_BLANK_CLASS);
      } catch {
        /* the stand-in's document went first */
      }
    };
    // THE PICK (BT-13): the comment layer asks, through a function on the
    // picture's window, what element of the web page is at a point of the
    // picture; native answers a `pick` with the same `n`. Offered only while
    // native says it answers one.
    const waiting = new Map<number, (el: BrowserPickedElement | null) => void>();
    const pick = (x: number, y: number) =>
      new Promise<PickedBox | null>((resolve) => {
        const w = frame.clientWidth;
        if (!(w > 0) || !Number.isFinite(x) || !Number.isFinite(y)) return resolve(null);
        pickSeq.current = (pickSeq.current % 1_000_000_000) + 1;
        const n = pickSeq.current;
        const timer = window.setTimeout(() => {
          waiting.delete(n);
          resolve(null);
        }, PICK_WAIT_MS);
        waiting.set(n, (el) => {
          window.clearTimeout(timer);
          resolve(el ? { id: el.id, path: el.path, tag: el.tag, text: el.text, rect: { left: el.rect[0], top: el.rect[1], width: el.rect[2], height: el.rect[3] } } : null);
        });
        send({ op: "pick", n, x, y, w });
      });
    onPick.current = ({ n, el }) => {
      const done = waiting.get(n);
      waiting.delete(n);
      done?.(el);
    };
    const offerPick = () => {
      try {
        const win = frame.contentWindow as (Window & Record<string, unknown>) | null;
        if (!win) return;
        if (api.pickNative?.()) win[PICK_HOOK] = pick;
        else delete win[PICK_HOOK];
      } catch {
        /* the stand-in's window went first */
      }
    };
    const restActive = () => {
      const a = document.activeElement;
      return !a || a === document.body || a === slotRef.current || a === frame;
    };
    const thaw = (keyboard: boolean) => {
      asked = 0;
      window.clearTimeout(clearTimer);
      window.clearTimeout(waitTimer);
      if (!frozenRef.current) return clearPicture();
      frozenRef.current = false;
      setFrozen(false);
      // The picture stays under the view until native has put it back: no
      // blank beat on the way out either.
      clearTimer = window.setTimeout(() => {
        if (!asked) clearPicture();
      }, PICTURE_HOLD_MS);
      // Back to the web page only when this tab still has the keyboard (the
      // round's composer was in the stand-in): never from the chat's own.
      if (keyboard && document.hasFocus() && restActive()) giveKeyboard();
    };
    const check = () => {
      const on = !!doc && annRoundOn(doc);
      if (on === roundOn) return;
      roundOn = on;
      if (!on) return thaw(true);
      offerPick();
      // A fresh picture every round: the page has moved on since the last.
      shotSeq.current = (shotSeq.current % 1_000_000_000) + 1;
      asked = shotSeq.current;
      tries = SHOT_TRIES;
      const n = asked;
      window.clearTimeout(waitTimer);
      waitTimer = window.setTimeout(() => freezeBlank(n), SHOT_WAIT_MS);
      send({ op: "shot", n });
    };
    // The view hides once what stands in for it is painted: no blank beat.
    const freeze = (n: number) =>
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (asked !== n) return;
          window.clearTimeout(waitTimer);
          frozenRef.current = true;
          setFrozen(true);
        }),
      );
    // No picture after all: a plain page in the app's colours that says so
    // (a picture arriving later still replaces it).
    const freezeBlank = (n: number) => {
      const body = doc?.body;
      if (n !== asked || !body || painted === n || frozenRef.current) return;
      const root = getComputedStyle(document.documentElement);
      const page = getComputedStyle(document.body);
      body.style.removeProperty("background-image"); // a last round's, still held
      body.style.backgroundColor = root.getPropertyValue("--bg").trim() || page.backgroundColor;
      body.style.color = root.getPropertyValue("--fg").trim() || page.color;
      body.classList.add(STAND_IN_BLANK_CLASS);
      freeze(n);
    };
    onShot.current = ({ n, data }) => {
      const body = doc?.body;
      if (n !== asked || !body) return;
      // No picture: asked again a few times (a view native is still putting
      // back has none), then the round goes on over the blank stand-in.
      if (!data) {
        if (tries-- > 0)
          window.setTimeout(() => {
            if (asked === n) send({ op: "shot", n });
          }, SHOT_RETRY_MS);
        else freezeBlank(n);
        return;
      }
      // Hidden only once the picture is painted: no blank beat between the
      // view and its picture.
      const img = new Image();
      img.src = data;
      void img
        .decode()
        .catch(() => {})
        .then(() => {
          if (asked !== n) return;
          painted = n;
          body.classList.remove(STAND_IN_BLANK_CLASS);
          body.style.backgroundImage = `url("${data}")`;
          freeze(n);
        });
    };
    // The layer's shadow root holds the bar: watched as it arrives.
    const watchLayer = () => {
      const root = doc ? annLayerRootOf(doc) : null;
      if (!observer || !root || watched.has(root)) return;
      watched.add(root);
      observer.observe(root as unknown as Node, { subtree: true, attributes: true, attributeFilter: ["class"] });
    };
    const attach = () => {
      let next: Document | null = null;
      try {
        next = frame.contentDocument;
      } catch {
        next = null;
      }
      if (!next || !next.body || next.location.href === "about:blank") return;
      offerPick();
      if (next === doc) return;
      observer?.disconnect();
      doc = next;
      observer = new MutationObserver(() => {
        watchLayer();
        check();
      });
      observer.observe(next.documentElement, { attributes: true, attributeFilter: ["style"] });
      observer.observe(next.body, { childList: true });
      watchLayer();
      check();
    };
    frame.addEventListener("load", attach);
    attach();
    return () => {
      frame.removeEventListener("load", attach);
      observer?.disconnect();
      onShot.current = () => {};
      onPick.current = () => {};
      for (const done of waiting.values()) done(null);
      waiting.clear();
      thaw(false);
      window.clearTimeout(clearTimer);
      window.clearTimeout(waitTimer);
    };
    // Per stand-in: it exists while the view is shown.
  }, [shown]);

  // THE TAB'S ICON: the site's, while it is on that site; the shell's back
  // on leaving it (and when this page goes).
  useEffect(() => {
    const href = icon?.href;
    if (!href) return;
    const link = iconLink();
    if (!link) return;
    const was = link.getAttribute("href");
    link.setAttribute("href", href);
    return () => {
      if (was === null) link.removeAttribute("href");
      else link.setAttribute("href", was);
    };
  }, [icon?.href]);

  // ---- the bar ---------------------------------------------------------------

  // THE FIELD'S KEYBOARD, tracked (Chrome's rules, D1740): the window losing
  // the keyboard (to the web view, another app) takes it from the field; the
  // window's return hands the field its focus back first, before the press
  // that brought it — that focus is no press on a focused field. A press's
  // release anywhere (a drag may end off the field) settles its selection.
  useEffect(() => {
    let refocusTimer = 0;
    const onWinBlur = () => {
      fieldFocus.current = false;
    };
    const onWinFocus = () => {
      refocus.current = true;
      window.clearTimeout(refocusTimer);
      refocusTimer = window.setTimeout(() => {
        refocus.current = false;
      }, 0);
    };
    const onRelease = (e: MouseEvent) => {
      fieldPress.current = false;
      const input = inputRef.current;
      const at = pressAt.current;
      pressAt.current = null;
      if (!selectOnRelease.current || !input) return;
      selectOnRelease.current = false;
      // A drag keeps what it selected; a plain click selects all — whatever
      // selection the field still held from before it lost the keyboard.
      const dragged = !!at && Math.hypot(e.clientX - at.x, e.clientY - at.y) > 4;
      if (document.activeElement !== input || dragged) return;
      input.select();
      // A click INSIDE a selection the field still held collapses it after
      // this release (the engine's own click rule): select again once it has.
      window.setTimeout(() => {
        if (document.activeElement === input && !fieldPress.current && input.selectionStart === input.selectionEnd) input.select();
      }, 0);
    };
    window.addEventListener("blur", onWinBlur);
    window.addEventListener("focus", onWinFocus);
    document.addEventListener("mouseup", onRelease, true);
    return () => {
      window.clearTimeout(refocusTimer);
      window.removeEventListener("blur", onWinBlur);
      window.removeEventListener("focus", onWinFocus);
      document.removeEventListener("mouseup", onRelease, true);
    };
  }, []);
  // Esc's revert selects the page's address whole once React has written it.
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (wholeIfAddress.current && input) {
      wholeIfAddress.current = false;
      if (document.activeElement === input && input.value === atRestRef.current) input.select();
    }
    if (!selectAllNext.current || !input) return;
    selectAllNext.current = false;
    if (document.activeElement === input) input.select();
  });

  const atRest = fieldAddress(shownAddress, !!url);
  atRestRef.current = atRest;

  // A ROW PICKED in the suggestions. A web address loads here (⌘↩: a new
  // browser tab); an open tab is shown; an app, canvas or file replaces a
  // blank tab's page as the new tab's page does (NewTab `go`), else opens by
  // the open rules — a new tab, or the tab already on it (D1585).
  const pickRow = (row: OmniRow, how: OmniPick) => {
    const input = inputRef.current;
    const host = workspaceHost();
    if (row.kind === "tab" && row.tabId) {
      host?.switchToTab?.(window, row.tabId);
      input?.blur();
      return;
    }
    if (row.kind === "url" || row.kind === "go" || row.kind === "search") {
      if (how.newTab && host) {
        // A new tab of the same profile (D1741).
        host.openPage(browserPageUrl(row.href, { profile: profileOf(location.href) }), { newTab: true });
        input?.blur();
        return;
      }
      typedLoad.current = how.typed ? { url: row.href, started: false, at: Date.now() } : null;
      load(row.href);
      input?.blur();
      send({ op: "focus" });
      return;
    }
    // A blank tab (or an untouched start page, D1740) BECOMES the page: a hop
    // that asks to stay in its tab (router `stay`, the host's `takeHop` →
    // `hopInTab`) — or, when another tab is already on it, that tab is shown
    // (D1585) and this one stays.
    if (how.newTab && host) host.openPage(row.href, { newTab: true });
    else if (!url || startRef.current || !host) void navigateUrl(row.href, { stay: true });
    else host.openPage(row.href);
    input?.blur();
  };
  const omni = useOmnibox({ enabled: !!api, blank: !url || startPage, home, canvasesOn, inputRef, onPick: pickRow });
  // ONE POLL FOR THE PAGE (D1784, D1793): the pill stack's pills while it may
  // show, and a call's questions while this tab listens — whether or not the
  // panel is open or the tab is the one on screen, so a question arriving
  // here can mark the tab in the strip. The cards show only with the panel
  // closed (its block is the one place then).
  const dismissedKey = dismissKey(url, startPage);
  const pillsAsk =
    !!api && gates.pills && tab.on && !tab.gone && !!dismissedKey && pagePillsAsk({ on: pagePillsOn, panelOpen, fullscreen, dismissed: pillsHidden.has(dismissedKey) });
  const callAsk = !!api && tab.on && !tab.gone && pagePillsOn && !!heard && heard.state !== "error" && !startPage;
  const pollTarget: PillTarget | null = pillsAsk || callAsk ? { url: url ?? "", profile: tab.profile, start: startPage, site: null } : null;
  const pollRef = useRef(pollTarget);
  pollRef.current = pollTarget;
  const page = useSuggestionPills(pollTarget, () => pollRef.current, { noSignin: true });
  const callQuestions = callAsk ? page.questions : [];
  useCallAttention(callQuestions);

  // THE FIELD TAKES THE KEYBOARD. From a press on it: the press's release
  // decides the selection. Handed back by the window's return: its text and
  // selection as they were. Any other way (Tab, the page's own focus): all
  // of it selected.
  const onFieldFocus = (e: FocusEvent<HTMLInputElement>) => {
    if (api) omni.focus(atRest);
    else setDraft(atRest);
    if (refocus.current && !fieldPress.current) {
      wholeIfAddress.current = e.currentTarget.value !== atRest || (leftWith.current !== null && leftWith.current !== atRest);
      return;
    }
    fieldFocus.current = true;
    if (!fieldPress.current) e.currentTarget.select();
  };
  // A PRESS ON THE FIELD (Chrome's OnMousePressed): left or right, while it
  // does not have the keyboard, selects it all on release.
  const onFieldPress = (e: ReactMouseEvent<HTMLInputElement>) => {
    const input = e.currentTarget;
    const had = fieldFocus.current && document.activeElement === input && document.hasFocus();
    fieldPress.current = true;
    selectOnRelease.current = (e.button === 0 || e.button === 2) && !had;
    pressAt.current = { x: e.clientX, y: e.clientY };
    fieldFocus.current = true;
  };
  const onFieldKey = (e: KeyboardEvent<HTMLInputElement>) => {
    // An input method's own Enter / Escape (confirming a composition) is
    // not the reader submitting the address.
    if (e.nativeEvent.isComposing) return;
    // The reader is at the field: it no longer needs holding there, and it
    // has the keyboard (typing after the window's return).
    wantsField.current = false;
    fieldFocus.current = true;
    // The list's own keys first: Enter on its selected row, the arrows, Tab,
    // Esc on a row's text or the open list, Shift+Delete.
    if (api && omni.key(e)) return;
    if (e.key === "Enter") {
      e.preventDefault();
      const next = normalizeAddress(e.currentTarget.value);
      if (!next) return;
      setDraft(null);
      if (!api) {
        // Not here: the address still changes, for "Open in browser".
        endStart();
        viewUrl.current = next;
        setUrl(next);
        setShownAddress(next);
        history.replaceState(history.state, "", browserPageUrl(next, { ...keptOf(location.href), start: false }));
        e.currentTarget.blur();
        return;
      }
      // The list down (an Esc took it away): the typed text, as before it.
      typedLoad.current = next.startsWith(WEB_SEARCH_PREFIX) ? null : { url: next, started: false, at: Date.now() };
      load(next);
      e.currentTarget.blur();
      send({ op: "focus" });
    } else if (e.key === "Escape") {
      // THE REST OF CHROME'S ESC LADDER (D1740), the list's own steps done:
      // edited text goes back to the page's address, all selected, the
      // keyboard staying; nothing edited, the keyboard goes to the page.
      e.preventDefault();
      if (e.currentTarget.value !== atRest) {
        setDraft(null);
        if (api) omni.restore(atRest);
        selectAllNext.current = true;
        return;
      }
      if (shownRef.current) {
        e.currentTarget.blur();
        send({ op: "focus" });
      }
    }
  };

  // Not while the view is off the web (`about:blank`, a `blob:`): `url` is
  // then a page the reader is no longer looking at.
  const canOpenOutside = !!url && isWebUrl(shownAddress);
  const openOutside = () => {
    if (!url || !canOpenOutside) return;
    if (api) api.external(url);
    else window.open(url, "_blank", "noopener");
  };

  let note: { title: string; line?: string; action?: { label: string; run: () => void } } | null = null;
  if (!api) {
    note = {
      // True wherever the page can land without its view: a plain browser,
      // the desktop app with browser tabs switched off, a WebKit window.
      title: "This web page can't be shown in a tab here.",
      ...(chromeMissing() ? { line: NEEDS_CHROME } : {}),
      ...(url ? { action: { label: "Open in browser", run: openOutside } } : {}),
    };
  } else if (status.kind === "fail") {
    const failed = status.url;
    note = {
      title: "Can't open this page",
      line: [hostOf(failed), failReason(status.code, status.text)].filter(Boolean).join(" — "),
      // Again on the same address: a start page's failed load stays a start page.
      action: { label: "Try again", run: () => (isWebUrl(failed) ? load(failed, true) : (setStatus(OK), send({ op: "nav", do: "reload" }))) },
    };
  } else if (status.kind === "crash") {
    note = {
      title: "This page stopped working",
      action: {
        label: "Reload",
        run: () => {
          setStatus(OK);
          send({ op: "nav", do: "reload" });
        },
      },
    };
  }

  const navButton = (label: string, icon: ReactNode, disabled: boolean, run: () => void) => (
    <button type="button" className="bar-ctl bar-ctl-icon" aria-label={label} data-hint={label} disabled={disabled} onClick={run}>
      {icon}
    </button>
  );
  const nav = (step: "back" | "forward" | "reload" | "stop") => {
    if (step !== "stop") setStatus(OK);
    send({ op: "nav", do: step });
  };

  return (
    <>
      <div id="breadcrumb" className="browser-bar">
        <div className="browser-nav">
          {navButton("Back", <ArrowLeft {...ICON} />, !api || !canBack, () => nav("back"))}
          {navButton("Forward", <ArrowRight {...ICON} />, !api || !canForward, () => nav("forward"))}
          {loading
            ? navButton("Stop", <X {...ICON} />, !api, () => nav("stop"))
            : navButton("Reload", <RotateCw {...ICON} />, !api || !url, () => nav("reload"))}
        </div>
        {/* Chrome's tune icon: the site's permissions, and what the page
            uses now (D1788). On a web page only, never a start page, and
            only on a host that answers it (D1810). */}
        {gates.sitePermissions && canOpenOutside && !startPage && (
          <SitePermissionsControl
            site={hostOf(shownAddress) ?? ""}
            capture={gates.inUse ? capture : null}
            sharing={gates.sharing}
            info={sitePerms}
            hint={permHint}
            disabled={!api}
            onAsk={() => send({ op: "perm", do: "get" })}
            onSet={(kind, state) => send({ op: "perm", do: "set", kind, state })}
            onReset={() => send({ op: "perm", do: "reset" })}
            onReload={() => {
              setSitePerms((p) => (p ? { ...p, reload: false } : p));
              nav("reload");
            }}
            onHintDone={endPermHint}
          />
        )}
        {!gates.sitePermissions && canOpenOutside && !startPage && <InUseMark capture={gates.inUse ? capture : null} />}
        <input
          ref={inputRef}
          className="browser-address"
          type="text"
          aria-label="Address"
          placeholder="Search or enter address"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          {...omni.aria}
          value={api ? (omni.editing ? omni.value : atRest) : (draft ?? atRest)}
          onChange={(e) => (api ? omni.change(e) : setDraft(e.currentTarget.value))}
          onFocus={onFieldFocus}
          onMouseDown={onFieldPress}
          // A right-click's menu comes on the press (macOS): the selection
          // is settled before it, not on a release the menu takes.
          onContextMenu={(e) => {
            if (!selectOnRelease.current) return;
            selectOnRelease.current = false;
            e.currentTarget.select();
          }}
          onBlur={(e) => {
            fieldFocus.current = false;
            leftWith.current = e.currentTarget.value;
            if (api) omni.blur();
            else setDraft(null);
          }}
          onKeyDown={onFieldKey}
        />
        {omni.list}
        {navButton("Open in default browser", <ExternalLink {...ICON} />, !canOpenOutside, openOutside)}
        {listenOffered && (
          <ListenControl
            mark={heard}
            disabled={!api || !canOpenOutside}
            onToggle={(on) => {
              // An error line goes on the press: there is nothing to stop.
              if (!on && heard?.state === "error") setHeard(null);
              send({ op: "listen", on });
            }}
          />
        )}
        {/* A video the engine cannot play (no H.264 / AAC): one quiet
            line in the bar, never over the page. */}
        {mediaAt !== null && mediaAt === url && canOpenOutside && (
          <span className="browser-bar-line" role="status">
            <span className="browser-bar-line-text">This video uses a format the built-in browser can&apos;t play yet.</span>
            <button type="button" className="btn btn-secondary browser-bar-line-btn" onClick={openOutside}>
              Open in default browser
            </button>
          </span>
        )}
        {/* An untouched start page is a blank tab to the circle: another
            profile switches it in place. */}
        {/* Browser tabs switched on after this run's engine started (D1749):
            one quiet line where the profile circle would be. */}
        {profilesNeedRestart(profiles) && (
          <span className="browser-restart-line" role="status">
            <span className="browser-restart-text">Restart {displayName()} to use profiles</span>
            <button type="button" className="btn btn-secondary browser-restart-btn" onClick={() => restartForProfiles()}>
              Restart now
            </button>
          </span>
        )}
        <ProfileButton api={api} profile={tab.profile} on={tab.on} url={startPage ? null : url} />
        {loading && <div className="browser-progress" aria-hidden="true" />}
      </div>
      <CallCards
        questions={callQuestions}
        slotRef={slotRef}
        hidden={!api || !tab.on || tab.gone || fullscreen || panelOpen}
        onHandoff={(prompt) => workspaceHost()?.runTabPill?.(window, prompt)}
      />
      <PagePills
        target={pillsAsk ? pollTarget : null}
        pills={pillsAsk ? page.pills : []}
        hold={page.hold}
        slotRef={slotRef}
        onPick={(p) => {
          notePillClick(pollTarget, p);
          workspaceHost()?.runTabPill?.(window, p.prompt);
        }}
        onDismiss={() => setPillsHidden(addDismissed(sessionStore(), dismissedKey))}
      />
      <div id="content" className="browser-content">
        <div
          ref={slotRef}
          className="browser-slot"
          tabIndex={0}
          aria-label={title || hostOf(url) || "Web page"}
          onFocus={(e) => {
            // The slot itself, not a button of a notice inside it.
            if (e.target === e.currentTarget) giveKeyboard();
          }}
        >
          {shown && (
            <iframe
              ref={standInRef}
              className="browser-stand-in"
              title={title || hostOf(url) || "Web page"}
              srcDoc={STAND_IN_SRCDOC}
              data-fused-annotate-target=""
              tabIndex={-1}
              aria-hidden={!frozen}
              style={frozen ? { pointerEvents: "auto" } : undefined}
            />
          )}
          {/* Over the stand-in, as a native view is; under it while the
              page's picture stands in for it. */}
          {shown && streams && (
            <ChromeStream ref={streamRef} stream={() => api?.stream?.(boot.id)} hidden={frozen} onNav={nav} canBack={canBack} canForward={canForward} />
          )}
          {api && tab.gone && <ProfileGone api={api} url={url} />}
          {note && !tab.gone && (
            <div className="browser-note" role="status">
              <div className="browser-note-title">{note.title}</div>
              {note.line && <div className="browser-note-line">{note.line}</div>}
              {note.action && (
                <button type="button" className="btn btn-secondary" onClick={note.action.run}>
                  {note.action.label}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </>
  );
}

/** The window's session storage (shared by its tab frames), or null. */
function sessionStore(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}
