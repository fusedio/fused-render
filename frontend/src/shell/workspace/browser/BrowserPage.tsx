// A BROWSER TAB'S PAGE (SPEC §58): `/browser?url=<web url>` in a tab frame. It
// draws the bar every tab's page draws (Back, Forward, Reload / Stop, the
// address field, "Open in default browser") and a SLOT under it, which the
// native side covers with a real web view. The page never talks to native
// itself: it hands the host a port (workspace-bridge `BrowserPort`) and asks
// for everything through `browser`. Where that does not exist — a plain
// browser, the flag off, a window without the native half — the page says
// the page cannot be shown in a tab here, and offers the url outside.
//
// The slot's own content shows only while no view covers it: a blank tab's
// empty page, a failed load, a crashed page, or that notice. In those states
// the page reports no rect, so the view is hidden.
//
// Its address follows the view (`history.replaceState` on each `state` on a
// web url), so the host's `_tabs` and a reload bring the tab back where it
// was. The field follows it on ANY url (`fieldAddress`): it never names a
// site the view has left.
import { useEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent, type ReactNode } from "react";
import { ArrowLeft, ArrowRight, ExternalLink, RotateCw, X } from "lucide-react";
import { useDocumentTitle } from "@platform/lib/hooks";
import { isMod } from "@platform/lib/platform";
import { isTabHidden, TAB_VISIBILITY_EVENT } from "@platform/lib/pause-while-hidden";
import { workspaceHost, type BrowserPort, type WorkspaceBrowserApi } from "@platform/lib/workspace-bridge";
import type { BrowserNativeEvent } from "@platform/lib/browser-native";
import { adoptIdOf, browserPageUrl, failReason, fieldAddress, frameFocusTarget, hostOf, isWebUrl, normalizeAddress, webUrlOf } from "./browser-lib";

type Status =
  | { kind: "ok" }
  | { kind: "fail"; url: string; code: number; text: string }
  | { kind: "crash" };

const OK: Status = { kind: "ok" };
const ICON = { size: 16, strokeWidth: 2, "aria-hidden": true } as const;

/** The host's browser tabs, when this page is in a tab of a window that has
 *  them (read once: a window is a host, with the feature, for its life). */
function browserApi(): WorkspaceBrowserApi | null {
  try {
    return workspaceHost()?.browser ?? null;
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

export default function BrowserPage() {
  const api = useMemo(browserApi, []);
  // Fixed at mount: the view this page shows, and the url it is made on.
  const boot = useMemo(() => {
    const adopted = adoptIdOf(location.href);
    return { id: adopted ?? newViewId(), adopt: adopted !== null, url: webUrlOf(location.href) };
  }, []);

  // `url` is the page's own address (what reload and "Open in default
  // browser" use): web addresses only. `shownAddress` is where the view
  // REALLY is, as it last said — any scheme — and is what the field shows: a
  // page that sends its popup to `about:blank` and draws a sign-in form there
  // must not keep the last site's name in the field (`fieldAddress`).
  const [url, setUrl] = useState<string | null>(boot.url);
  const [shownAddress, setShownAddress] = useState<string | null>(boot.url);
  const [title, setTitle] = useState("");
  const [loading, setLoading] = useState(false);
  const [canBack, setCanBack] = useState(false);
  const [canForward, setCanForward] = useState(false);
  const [status, setStatus] = useState<Status>(OK);
  // The site's icon, and the host it belongs to (a hop to another site puts
  // the shell's back until that site's arrives).
  const [icon, setIcon] = useState<{ href: string; host: string | null } | null>(null);
  // What the field holds while it has the keyboard; null at rest (it then
  // shows the view's url).
  const [draft, setDraft] = useState<string | null>(null);

  const slotRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // The web url the VIEW is on (or loading), as this page last heard or
  // asked: a location naming another one came from a Back / Forward here.
  const viewUrl = useRef<string | null>(boot.url);
  // Is the view on screen (read by the host every frame through `rect`)? An
  // adopted popup is, before it has a web url (it opened blank).
  const shown = !!api && (!!url || boot.adopt) && status.kind === "ok";
  const shownRef = useRef(shown);
  shownRef.current = shown;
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
  // The keyboard to the web view — only while it is on screen.
  const giveKeyboard = () => {
    if (shownRef.current && !isTabHidden()) send({ op: "focus" });
  };
  // A BLANK TAB WANTS ITS FIELD from mount until the reader acts (a press
  // anywhere, a key in the field, the tab hidden): whoever focuses the frame
  // meanwhile (the + menu closing onto it) gets the field focused again.
  const wantsField = useRef(!!api && !boot.url && !boot.adopt);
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
  };

  // A web url the page itself sends the view to: the address follows at once,
  // so a location sync meanwhile never reads as a Back to the old one.
  const load = (next: string) => {
    viewUrl.current = next;
    setUrl(next);
    setShownAddress(next);
    setStatus(OK);
    if (webUrlOf(location.href) !== next) history.replaceState(history.state, "", browserPageUrl(next));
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
        viewUrl.current = e.url;
        setUrl(e.url);
        if (webUrlOf(location.href) !== e.url) history.replaceState(history.state, "", browserPageUrl(e.url));
        return;
      }
      case "icon":
        if (isWebUrl(e.href)) setIcon({ href: e.href, host: hostOf(viewUrl.current) });
        return;
      case "fail":
        setLoading(false);
        setStatus({ kind: "fail", url: e.url || viewUrl.current || "", code: e.code, text: e.text });
        return;
      case "crash":
        setLoading(false);
        setStatus({ kind: "crash" });
        return;
      default:
        // `close`: the host closes this tab.
        return;
    }
  };

  // ATTACH: the host shows this page's view from now on, and lets go of it
  // when the page goes (unmount, or the document being left).
  useEffect(() => {
    if (!api) return;
    const port: BrowserPort = {
      id: boot.id,
      url: boot.url,
      adopt: boot.adopt,
      rect: () => {
        const el = slotRef.current;
        if (!shownRef.current || !el) return null;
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
    if (boot.adopt) history.replaceState(history.state, "", browserPageUrl(boot.url));
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) attach();
    };
    window.addEventListener("pagehide", detach);
    window.addEventListener("pageshow", onShow);
    // A new tab on a page (or an adopted popup): the keyboard to the page. A
    // blank one: to the address field.
    if (boot.url || boot.adopt) giveKeyboard();
    else focusAddress();
    return () => {
      window.removeEventListener("pagehide", detach);
      window.removeEventListener("pageshow", onShow);
      detach();
    };
    // Once per mount: everything it reads is fixed at mount or read live.
  }, []);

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
        wantsField.current = false;
        return;
      }
      if (shownRef.current) giveKeyboard();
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

  // A press that focuses the field: its mouse-up must not drop a caret in
  // the selection.
  const pressFocus = useRef(false);
  const atRest = fieldAddress(shownAddress, !!url);
  const onFieldFocus = (e: FocusEvent<HTMLInputElement>) => {
    setDraft(atRest);
    e.currentTarget.select();
  };
  const onFieldKey = (e: KeyboardEvent<HTMLInputElement>) => {
    // An input method's own Enter / Escape (confirming a composition) is
    // not the reader submitting the address.
    if (e.nativeEvent.isComposing) return;
    // The reader is at the field: it no longer needs holding there.
    wantsField.current = false;
    if (e.key === "Enter") {
      e.preventDefault();
      const next = normalizeAddress(e.currentTarget.value);
      if (!next) return;
      setDraft(null);
      if (!api) {
        // Not here: the address still changes, for "Open in browser".
        viewUrl.current = next;
        setUrl(next);
        setShownAddress(next);
        history.replaceState(history.state, "", browserPageUrl(next));
        e.currentTarget.blur();
        return;
      }
      load(next);
      e.currentTarget.blur();
      send({ op: "focus" });
    } else if (e.key === "Escape") {
      e.preventDefault();
      setDraft(null);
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
      ...(url ? { action: { label: "Open in browser", run: openOutside } } : {}),
    };
  } else if (status.kind === "fail") {
    const failed = status.url;
    note = {
      title: "Can't open this page",
      line: [hostOf(failed), failReason(status.code, status.text)].filter(Boolean).join(" — "),
      action: { label: "Try again", run: () => (isWebUrl(failed) ? load(failed) : (setStatus(OK), send({ op: "nav", do: "reload" }))) },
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
          value={draft ?? atRest}
          onChange={(e) => setDraft(e.currentTarget.value)}
          onFocus={onFieldFocus}
          // A click that focuses the field keeps it all selected (the mouse-up
          // would otherwise drop a caret where it landed).
          onMouseDown={(e) => {
            pressFocus.current = document.activeElement !== e.currentTarget;
          }}
          onMouseUp={(e) => {
            if (!pressFocus.current) return;
            pressFocus.current = false;
            e.preventDefault();
          }}
          onBlur={() => setDraft(null)}
          onKeyDown={onFieldKey}
        />
        {navButton("Open in default browser", <ExternalLink {...ICON} />, !canOpenOutside, openOutside)}
        {loading && <div className="browser-progress" aria-hidden="true" />}
      </div>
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
          {note && (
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
