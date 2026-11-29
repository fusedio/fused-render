// SIDEBAR PREVIEWS' CARDS (left-peek-store has the story): one window A card
// per sidebar entry — a collapsed rail icon or an expanded row, one card per
// key for both — to the RIGHT of the sidebar — the Claude rail's
// chassis (DoorCard, `side: "left"`), mounted once in the shell (App.tsx,
// beside ModePeek) so a page hop never remounts a held card.
//
// WHAT A CARD SHOWS (left-peek-lib `LeftPeekShow`): a page, chrome-free, in a
// frame behind the param boundary (peek-frame `PeekFrame`) — mounted while
// the card is up and a beat after, never before its first opening; a
// project's `preview.png` while a preview (its live page once pinned, or when
// it has no still). THE HOME CARD has a file search in its head (`searchHome`,
// Home's own FilesSearch): typing lays the results over the listing, Escape
// (or emptying the box) takes them away. Everything opens IN THE CARD — a
// result, a folder in the listing — and ← Back walks the card's trail
// (left-peek-lib `HomeStep`); only Open takes the page there: the view the
// card is on, or Home with the query while the results show.
// No spinner but on the slow pages, and a project's still stays under its live
// page, which fades in over it once drawn (left-peek-lib `leftFrameLook`).
//
// A PREVIEW'S FRAME IS SHIELDED (`.claude-left-peek:not(.is-live)`, claude-
// rail.css): it takes no pointer, so the pointer over it is over the card
// (the hover's grace and the bridge read it) and a press there is a press
// inside the card — it makes the card temp, and the frame then takes the
// pointer. A frame that takes the keyboard on its own while a preview hands
// it back (peek-frame `reclaimFocus`). THE WHEEL AND THE FIRST PRESS STILL
// REACH THE PAGE (frame-reach; owner, 2026-11-29): the wheel over a preview
// scrolls the page under the pointer, and the press that makes the card temp
// is replayed on what it was aimed at — the shield held over the frame until
// that press is up (`data-pressing`), so its click is the card body's.
//
// THE HEAD: the pin (RailPinButton, the Git and mode cards'), the icon and
// title, the Home card's ← Back and search box, and Open — the entry's Open
// (the Home card's: what it shows), then the card goes. In a workspace host
// only a favourite's card has the pin (SPEC §56 WS-28).
import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type MutableRefObject, type PointerEvent as ReactPointerEvent } from "react";
import { ArrowLeft } from "lucide-react";
import { NAV_EVENT, navigateUrl, urlForFsPath } from "@platform/lib/router";
import { DoorCard } from "@shell/claude-rail/DoorCard";
import { RailPinButton, useTempOutside } from "@shell/claude-rail/RailPin";
import { FRAME_LINGER_MS, PeekFrame, usePeekFrameRules } from "@shell/claude-rail/peek-frame";
import { forwardWheel, replayClick } from "./frame-reach";
import {
  bookmarkFrameSrc,
  cardOpenTarget,
  framePainted,
  frameSrcOf,
  type HomeStep,
  leftCardHolds,
  leftDoorSelector,
  leftFrameLook,
  leftPressVerdict,
  trailBack,
  trailFrameAt,
  trailNoResults,
  trailOpen,
  trailPage,
  trailResults,
} from "./left-peek-lib";
import { FilesSearch } from "@apps/explorer/FilesHome";
import { useIndexStatus } from "@platform/lib/index-status";
import { NewAppInline } from "@shell/CurrentAppsSection";
import {
  closeLeftCards,
  leftCardStore,
  leftItem,
  leftMove,
  leftSidebarFolded,
  leftSize,
  leftSwapReady,
  leftSwapRole,
  leftViewPress,
  useLeftPeek,
  type LeftPeekItem,
} from "./left-peek-store";
import { useSidebarState } from "@platform/lib/hooks";
import { isWorkspaceHost, workspaceHost } from "@platform/lib/workspace-bridge";
import { useLeftRailPeek } from "./left-rail-peek-flag";
import { installLeftRailZone } from "./left-rail-zone";

/** The scroll box a door stands in: the collapsed rail's scroll run
 *  (SidebarFrame `.sidebar-rail-scroll`), or the nearest box of the expanded
 *  sidebar that scrolls (a section's body, the sidebar itself). */
function scrollerOf(door: HTMLElement): HTMLElement | null {
  const run = door.closest<HTMLElement>(".sidebar-rail-scroll");
  if (run) return run;
  for (let el = door.parentElement; el && el.id !== "app"; el = el.parentElement) {
    const oy = getComputedStyle(el).overflowY;
    if ((oy === "auto" || oy === "scroll") && el.scrollHeight > el.clientHeight) return el;
    if (el.id === "sidebar") break;
  }
  return null;
}

function cssId(id: string): string {
  return "#" + id.replace(/([^\w-])/g, "\\$1");
}

/** SHIFT HELD while a host's card is up (owner, 2026-11-29: "shift should
 *  change the wordings open to new tab"): Open reads "Open in new tab", and a click
 *  in the preview opens there. Read from the keyboard — this window's and the
 *  card's own frame's (it has the keys once pressed) — and from the pointer
 *  over the card, which carries the key's state without a key event (Shift
 *  pressed before the card came up). Let go on blur: a key up elsewhere never
 *  arrives. */
function useShiftHeld(active: boolean, frameRef: MutableRefObject<HTMLIFrameElement | null>, frameKey: string | null) {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!active) {
      setHeld(false);
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Shift") setHeld(e.type === "keydown");
      else setHeld(e.shiftKey);
    };
    const letGo = () => setHeld(false);
    const wins: Window[] = [window];
    try {
      const w = frameRef.current?.contentWindow;
      if (w && w !== window) {
        void w.document;
        wins.push(w);
      }
    } catch {
      /* not ours to read */
    }
    for (const w of wins) {
      w.addEventListener("keydown", onKey, true);
      w.addEventListener("keyup", onKey, true);
    }
    window.addEventListener("blur", letGo);
    return () => {
      for (const w of wins) {
        w.removeEventListener("keydown", onKey, true);
        w.removeEventListener("keyup", onKey, true);
      }
      window.removeEventListener("blur", letGo);
    };
  }, [active, frameRef, frameKey]);
  const onPointer = useCallback(
    (e: { shiftKey: boolean }) => {
      if (active) setHeld(e.shiftKey);
    },
    [active],
  );
  return [held && active, onPointer] as const;
}

/** How long the spinner waits for a framed page to say it has drawn. */
const PAINT_WAIT_MS = 20_000;
/** The "+ New app" card's height: the composer and its chips (two rows of
 *  them in a card this narrow: they wrap, never scroll sideways), no more. */
const COMPOSE_HEIGHT = 340;

export function LeftPeek() {
  const on = useLeftRailPeek();
  const { keys, rail } = useLeftPeek();
  // THE LEFT ZONE (left-rail-zone): watched while the switch is on and the
  // collapsed rail stands.
  const railUp = rail !== null;
  useEffect(() => (on && railUp ? installLeftRailZone() : undefined), [on, railUp]);
  // `<html data-left-rail-peek>` WHILE THE SWITCH IS ON (claude-rail.css): the
  // collapsed rail's buttons take the Claude rail's gap-free hover box.
  useEffect(() => {
    if (!on) return;
    document.documentElement.setAttribute("data-left-rail-peek", "");
    return () => document.documentElement.removeAttribute("data-left-rail-peek");
  }, [on]);
  // THE SIDEBAR COLLAPSING OR EXPANDING puts down every card that is not
  // held; a held one re-places beside the new layout (left-peek-store
  // `leftSidebarFolded`).
  const { collapsed } = useSidebarState();
  const foldWas = useRef(collapsed);
  useEffect(() => {
    if (foldWas.current === collapsed) return;
    foldWas.current = collapsed;
    leftSidebarFolded();
  }, [collapsed]);
  // A PAGE HOP puts down every card that is not held (rail-pin-lib
  // `hopKeeps`): the URL's path changed.
  useEffect(() => {
    let path = location.pathname;
    const check = () => {
      if (location.pathname === path) return;
      path = location.pathname;
      closeLeftCards((_k, s) => s.held);
    };
    // In a workspace host the active tab's own hop (a search result, a
    // favourite's Open) reaches the host's URL as a location sync — a
    // replace, announced as `fused:urlchange` — not as a navigation.
    const sync = isWorkspaceHost() ? "fused:urlchange" : null;
    window.addEventListener(NAV_EVENT, check);
    window.addEventListener("popstate", check);
    if (sync) window.addEventListener(sync, check);
    return () => {
      window.removeEventListener(NAV_EVENT, check);
      window.removeEventListener("popstate", check);
      if (sync) window.removeEventListener(sync, check);
    };
  }, []);
  return (
    <>
      {keys.map((k) => (
        <LeftCard key={k} itemKey={k} on={on} collapsed={collapsed} />
      ))}
    </>
  );
}

function LeftCard({ itemKey, on, collapsed }: { itemKey: string; on: boolean; collapsed: boolean }) {
  const store = leftCardStore(itemKey);
  const snap = useLeftPeek();
  const { items, rail } = snap;
  // THE SWAP (left-peek-store): the newcomer, or the card held up under it.
  const swap = leftSwapRole(snap, itemKey);
  const item = items.get(itemKey) ?? null;
  // The facts the card last drew, while it fades out after its icon went.
  const last = useRef<LeftPeekItem | null>(item);
  if (item) last.current = item;
  const it = item ?? last.current;
  const card = store.useCard();
  const { up, pinned, held } = card;

  // THE FRAME: up, and a beat after (its fade).
  const [live, setLive] = useState(false);
  // Each time the frame mounts afresh (the card up again after its fade ran
  // out) is a new frame: `mounts` counts them (`frameKey` below).
  const [mounts, setMounts] = useState(0);
  const liveRef = useRef(false);
  liveRef.current = live;
  useEffect(() => {
    if (up) {
      if (!liveRef.current) setMounts((n) => n + 1);
      setLive(true);
      return;
    }
    const t = window.setTimeout(() => setLive(false), FRAME_LINGER_MS);
    return () => window.clearTimeout(t);
  }, [up]);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const temp = up && pinned && !held;
  usePeekFrameRules({ store, frameRef, up, temp, pinOnBlur: false, reclaimFocus: true, frameBlurCloses: true });
  // A TEMP CARD GOES ON A PRESS OUTSIDE — the left sidebar's own view
  // (left-peek-lib `leftPressVerdict`): the rest of the collapsed sidebar and
  // the other left cards close nothing; the page and the Claude rail do.
  useTempOutside({
    active: temp,
    flag: store.press,
    cardSelectors: [cssId(store.id)],
    ownSelectors: [leftDoorSelector(itemKey)],
    close: () => store.close(),
    classify: leftPressVerdict,
    viewFlag: leftViewPress,
  });

  // THE WHEEL AND THE FIRST PRESS, HANDED ON (header; frame-reach). Both
  // land on the body itself only while the frame is shielded — a live frame
  // takes them first, and the body's other content (a still, the composer,
  // the results) is its own.
  const bodyEl = useRef<HTMLDivElement | null>(null);
  const wheelOff = useRef<(() => void) | null>(null);
  const bodyRef = useCallback((el: HTMLDivElement | null) => {
    wheelOff.current?.();
    wheelOff.current = null;
    bodyEl.current = el;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const f = frameRef.current;
      if (e.target === el && f && forwardWheel(f, e)) e.preventDefault();
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    wheelOff.current = () => el.removeEventListener("wheel", onWheel);
  }, []);
  // The press on the shield: where, and on which frame. The shield stays up
  // (`data-pressing`) until the press is up, so the click is the body's.
  const press = useRef<{ x: number; y: number; frame: HTMLIFrameElement } | null>(null);
  // The card's Open as a new tab (set each render, where the card's api is).
  const shiftOpen = useRef<() => void>(() => {});
  const endPress = useCallback(() => {
    press.current = null;
    bodyEl.current?.removeAttribute("data-pressing");
  }, []);
  const onBodyPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const f = frameRef.current;
    press.current = null;
    if (e.button !== 0 || e.target !== e.currentTarget || !f) return;
    press.current = { x: e.clientX, y: e.clientY, frame: f };
    e.currentTarget.setAttribute("data-pressing", "");
    const off = () => {
      window.removeEventListener("pointerup", off, true);
      window.removeEventListener("pointercancel", off, true);
      // After the click this press makes (it reads `press`).
      window.setTimeout(endPress, 0);
    };
    window.addEventListener("pointerup", off, true);
    window.addEventListener("pointercancel", off, true);
  };
  const onBodyClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    const p = press.current;
    endPress();
    // Shift, in a host: the preview opens in a new tab, as its Open would —
    // over a project's still as over a shielded frame (the composer and the
    // results are their own).
    const still = (e.target as Element | null)?.classList?.contains("claude-left-peek-still") ?? false;
    if (e.shiftKey && isWorkspaceHost() && !compose && (e.target === e.currentTarget || still)) {
      shiftOpen.current();
      return;
    }
    if (!p || e.target !== e.currentTarget || p.frame !== frameRef.current || !p.frame.isConnected) return;
    // A drag is not a click.
    if (Math.hypot(e.clientX - p.x, e.clientY - p.y) > 6) return;
    replayClick(p.frame, e.clientX, e.clientY, e);
  };

  // A PROJECT'S STILL (left-peek-lib `frameSrcOf`): drawn while a preview,
  // and under its live page, which fades in over it once drawn (`leftFrameLook`);
  // one that does not load gives way to the live page.
  const show = it?.show ?? null;
  const still = show?.kind === "app" ? show.still : null;
  const [stillFailed, setStillFailed] = useState<string | null>(null);
  const failed = still !== null && stillFailed === still;
  // THE HOME CARD'S TRAIL (header; `searchHome`): its steps, its frame's
  // address (changed only to show another step — the frame's own hops are
  // its own), and where the frame says it is.
  // IN A WORKSPACE HOST EVERY CARD WITH A PAGE KEEPS ONE (SPEC §56 WS-39;
  // owner, 2026-11-28: "same with any bookmark or file explorer thing it
  // navigates and opens things inside unless I click Open … also have a back
  // button"): `homeSrc` is then the address the card frames by its own facts
  // (a project's live page once pinned; nothing while its still is drawn).
  const searchHome = show?.kind === "frame" ? (show.searchHome ?? null) : null;
  const ownSrc = show ? frameSrcOf(show, { pinned, stillFailed: failed }) : null;
  const homeSrc = searchHome !== null && show?.kind === "frame" ? show.src : isWorkspaceHost() ? ownSrc : null;
  const [trail, setTrail] = useState<HomeStep[] | null>(null);
  const [homeFrame, setHomeFrame] = useState<string | null>(homeSrc);
  // Each load the card asks for is a new frame, even on the address the frame
  // was first given (Back to it after the frame hopped on its own).
  const [frameGen, setFrameGen] = useState(0);
  const frameAt = useRef<string | null>(null);
  const [clearKey, setClearKey] = useState(0);
  const steps: HomeStep[] = homeSrc === null ? [] : (trail ?? [{ kind: "page", url: homeSrc }]);
  const topStep = steps[steps.length - 1] ?? null;
  const pageUrl = trailPage(steps);
  // The card put down (its fade over) starts over on ~.
  useEffect(() => {
    if (live && homeSrc !== null) return;
    setTrail(null);
    setHomeFrame(homeSrc);
    frameAt.current = null;
  }, [live, homeSrc]);
  // THE BASE ITSELF CHANGED while the card is up (a host's project card: its
  // picture, then — pressed — its live page): the trail starts over on it.
  const baseWas = useRef(homeSrc);
  useEffect(() => {
    if (!isWorkspaceHost() || baseWas.current === homeSrc) return;
    baseWas.current = homeSrc;
    setTrail(null);
    setHomeFrame(homeSrc);
    frameAt.current = null;
  }, [homeSrc]);
  // The step on top asks for another page than the frame is on: load it.
  useEffect(() => {
    if (pageUrl === null || pageUrl === frameAt.current) return;
    setHomeFrame(pageUrl);
    setFrameGen((n) => n + 1);
  }, [pageUrl]);
  const src = homeSrc !== null ? homeFrame : ownSrc;
  const [loaded, setLoaded] = useState<string | null>(null);
  // DRAWN YET? (left-peek-lib `framePainted`): the frame's `load` is only its
  // shell's document — the page behind it may still be resolving its view
  // and loading the file's own frame. Asked every 120 ms from the load; a
  // page that never says so is taken as drawn after PAINT_WAIT_MS. What the
  // card shows meanwhile — nothing, a spinner, a project's still — is
  // left-peek-lib `leftFrameLook`'s.
  const [painted, setPainted] = useState<string | null>(null);
  const paintPoll = useRef(0);
  useEffect(() => () => window.clearInterval(paintPoll.current), []);
  const compose = show?.kind === "compose";
  // THE HOME CARD'S SEARCH: the box in the head, its results in a layer
  // over the frame while they are the step on top.
  const [resultsEl, setResultsEl] = useState<HTMLDivElement | null>(null);
  const homeBase = useCallback((t: HomeStep[] | null): HomeStep[] => t ?? (homeSrc !== null ? [{ kind: "page", url: homeSrc }] : []), [homeSrc]);
  const onSearchActive = useCallback(
    (active: boolean) => setTrail((t) => (active ? trailResults(homeBase(t)) : trailNoResults(homeBase(t)))),
    [homeBase],
  );
  // Typing again over a page the results led to brings them back on top.
  const onSearchInput = useCallback((value: string) => {
    if (value.trim()) setTrail((t) => trailResults(homeBase(t)));
  }, [homeBase]);
  // A RESULT OPENS IN THE CARD: a row's link (caught before the row's own
  // click takes the page there) or the box's Enter / open row (`onGo`).
  const openInCard = useCallback((frameSrc: string | null) => {
    if (frameSrc) setTrail((t) => trailOpen(homeBase(t), frameSrc));
  }, [homeBase]);
  const onGo = useCallback((fsPath: string) => openInCard(bookmarkFrameSrc(urlForFsPath(fsPath))), [openInCard]);
  useEffect(() => {
    if (!resultsEl) return;
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as Element | null)?.closest?.("a[href]");
      if (!a || !resultsEl.contains(a)) return;
      const frameSrc = bookmarkFrameSrc(a.getAttribute("href") ?? "");
      if (!frameSrc) return;
      e.preventDefault();
      e.stopPropagation();
      openInCard(frameSrc);
    };
    resultsEl.addEventListener("click", onClick, true);
    return () => resultsEl.removeEventListener("click", onClick, true);
  }, [resultsEl, openInCard]);
  const back = useCallback(() => {
    if (topStep?.kind === "results") setClearKey((n) => n + 1);
    setTrail((t) => trailBack(homeBase(t)));
  }, [topStep, homeBase]);
  // THE FRAME WENT SOMEWHERE ON ITS OWN (a folder opened in the listing):
  // the trail hears it (left-peek-lib `trailFrameAt`).
  const frameHops = useRef<(() => void) | null>(null);
  useEffect(() => () => frameHops.current?.(), []);
  const watchFrame = useCallback(
    (inner: HTMLIFrameElement) => {
      frameHops.current?.();
      frameHops.current = null;
      if (homeSrc === null) return;
      let w: Window | null = null;
      try {
        w = inner.contentWindow;
      } catch {
        return;
      }
      if (!w) return;
      const win = w;
      const report = () => {
        let url: string;
        try {
          url = win.location.pathname + win.location.search + win.location.hash;
        } catch {
          return;
        }
        frameAt.current = url;
        setTrail((t) => trailFrameAt(homeBase(t), url));
      };
      const kinds = [NAV_EVENT, "popstate", "hashchange", "fused:urlchange"];
      for (const k of kinds) win.addEventListener(k, report);
      frameHops.current = () => {
        for (const k of kinds) win.removeEventListener(k, report);
      };
      report();
    },
    [homeSrc, homeBase],
  );
  // READY PER FRAME, NOT PER ADDRESS (CodeRabbit on #2495): a new frame on
  // the same address — the card back after its fade ran out — is not loaded
  // or painted yet. `loaded` and `painted`
  // name the frame they are about, and a new one drops the old one's poll.
  const frameKey = src !== null ? `${mounts}#${frameGen}#${src}` : null;
  useEffect(() => () => window.clearInterval(paintPoll.current), [frameKey]);
  const onFrameLoad = useCallback(
    (inner: HTMLIFrameElement) => {
      setLoaded(frameKey);
      window.clearInterval(paintPoll.current);
      const at = frameKey;
      const since = Date.now();
      const ask = () => {
        let ok = false;
        try {
          ok = framePainted(inner.contentDocument);
        } catch {
          ok = true;
        }
        if (!ok && inner.isConnected && Date.now() - since < PAINT_WAIT_MS) return false;
        window.clearInterval(paintPoll.current);
        setPainted(at);
        return true;
      };
      if (!ask()) paintPoll.current = window.setInterval(ask, 120);
      watchFrame(inner);
    },
    [frameKey, watchFrame],
  );

  const look = leftFrameLook({ show, stillOk: still !== null && !failed, frameKey, loaded, painted });
  // The newcomer is SHOWN (DoorCard `onVisible`: placed, then on) and its
  // content drawn (the composer, a still at once): the card it replaced goes.
  // Only once this opening's body is mounted (`live`): the first render of an
  // opening still carries the last one's frame facts.
  const [shown, setShown] = useState(false);
  const drawn = shown && live && (compose || look.ready);
  useEffect(() => {
    if (up && swap === "in" && drawn) leftSwapReady(itemKey);
  }, [up, swap, drawn, itemKey]);
  // ONLY A FAVOURITE'S CARD HOLDS (owner, 2026-11-28: "remove the pin for
  // everything on the left sidebar except the favourite bookmarks"): the rest
  // preview, and a press inside keeps them up until a press outside.
  // IN A WORKSPACE HOST only while the sidebar is collapsed (the pinned
  // favourite's icon), or while the card is already held (left-peek-lib
  // `leftCardHolds`; owner, 2026-11-29).
  const canHold = leftCardHolds({ favourite: itemKey.startsWith("pin:"), workspace: isWorkspaceHost(), collapsed, held });
  // Shift in a host: Open is "Open in new tab" (`useShiftHeld`).
  // Not the composer's: its Open is the New app modal, never a tab.
  const [shift, onShiftPointer] = useShiftHeld(up && isWorkspaceHost() && !compose, frameRef, loaded);

  const title = it?.title ?? "";
  // A TRAIL CARD'S OPEN (left-peek-lib `cardOpenTarget`): the view it is on
  // — Home with the query while the results show, else the framed page as
  // the page's own address; null (a host's other cards, still on the page
  // they came up on) leaves it to the entry's own Open.
  const searchBox = useRef<HTMLDivElement | null>(null);
  const homeOpenUrl = (): string | null => {
    if (homeSrc === null || !topStep) return null;
    return cardOpenTarget({
      base: homeSrc,
      top: topStep,
      searchHome: searchHome !== null,
      query: searchBox.current?.querySelector("input")?.value ?? "",
    });
  };
  // IN A WORKSPACE HOST THE SEARCH ROW'S CARD TAKES THE KEYBOARD when the
  // row's click brings it up held (no launcher: the row IS the search), the
  // box under the reader's hands. Not when the press was inside the card —
  // the keyboard is in its frame then, and stays there.
  useEffect(() => {
    if (!isWorkspaceHost() || searchHome === null || !pinned || !live) return;
    const t = window.setTimeout(() => {
      const a = document.activeElement;
      if (a && a !== document.body && !a.closest?.("#sidebar")) return;
      searchBox.current?.querySelector("input")?.focus({ preventScroll: true });
    }, 60);
    return () => window.clearTimeout(t);
  }, [searchHome, pinned, live]);
  const open = useCallback(
    (close: () => void, to: string | null, newTab: boolean) => {
      if (to !== null) {
        // Shift, in a workspace host: a new tab (the host's own open).
        const host = newTab ? workspaceHost() : null;
        if (host) {
          host.openPage(to, { newTab: true });
          close();
          return;
        }
        void navigateUrl(to).then((ok) => {
          if (ok !== false) close();
        });
        return;
      }
      const now = leftItem(itemKey);
      if (!now) return;
      const went = now.onOpen(newTab ? { newTab } : undefined);
      if (went instanceof Promise) {
        void went.then((ok) => {
          if (ok !== false) close();
        });
      } else close();
    },
    [itemKey],
  );

  return (
    <DoorCard
      store={store}
      side="left"
      rail={rail}
      ownMove={leftMove}
      sizeStore={leftSize}
      viewFlag={leftViewPress}
      scrollerOf={scrollerOf}
      className={
        "claude-left-peek" +
        (pinned ? " is-live" : "") +
        (swap === "in" ? " is-swap-in" : swap === "hold" ? " is-swap-hold" : swap === "cut" ? " is-swap-cut" : "")
      }
      ariaLabel={title || "Preview"}
      enabled={on && item !== null}
      onVisible={setShown}
      canHold={canHold}
      subOpen={false}
      {...(compose ? { wishHeight: COMPOSE_HEIGHT } : {})}
    >
      {(api) => {
        shiftOpen.current = () => open(api.close, homeOpenUrl(), true);
        return (
        <>
          <div className="claude-rail-peek-head" onPointerMove={onShiftPointer}>
            <div className="claude-rail-peek-row">
              {/* No ×: the pin in its seat (and the keyboard's landing) — a
                  favourite's only; the others land the keyboard on Open. */}
              {canHold && <RailPinButton variant="legacy" btnRef={api.closeRef} pinned={api.pin.pinned} onToggle={api.pin.onToggle} />}
              {homeSrc !== null && steps.length > 1 && (
                <button type="button" className="claude-rail-peek-btn claude-rail-peek-close" aria-label="Back" data-hint="Back" onClick={back}>
                  <ArrowLeft size={14} aria-hidden="true" />
                </button>
              )}
              <span className="claude-rail-tasks-title claude-rail-mode-title claude-left-peek-title">
                {it && (
                  <span className="claude-rail-mode-icon" aria-hidden="true">
                    {it.icon}
                  </span>
                )}
                {/* The Home card: its icon alone — the search box beside it says
                    the rest (owner, 2026-11-29: "only have home icon not home
                    text"); the card's own label still names it. */}
                {searchHome === null && <span className="claude-left-peek-name">{title}</span>}
              </span>
              {live && searchHome !== null ? (
                <CardSearch
                  home={searchHome}
                  resultsHost={resultsEl}
                  onActive={onSearchActive}
                  onInput={onSearchInput}
                  onGo={onGo}
                  clearKey={clearKey}
                  boxRef={searchBox}
                />
              ) : (
                <span className="claude-rail-peek-gap" aria-hidden="true" />
              )}
              <button
                type="button"
                ref={canHold ? undefined : api.closeRef}
                className="btn claude-rail-peek-open"
                // Shift: a new tab, in a workspace host.
                onClick={(e) => open(api.close, homeOpenUrl(), e.shiftKey && isWorkspaceHost())}
              >
                {shift ? "Open in new tab" : "Open"}
              </button>
            </div>
          </div>
          <div
            ref={bodyRef}
            onPointerDown={onBodyPointerDown}
            onClick={onBodyClick}
            onPointerMove={onShiftPointer}
            className={
              "claude-rail-peek-body claude-rail-mode-body claude-left-peek-body" +
              (look.ready ? " is-loaded" : "") +
              (compose ? " is-compose" : "")
            }
          >
            {/* The composer itself, no frame: mounted on the first opening and
                kept while the card is up, so a half-typed prompt survives the
                pointer leaving and coming back within the fade. */}
            {live && compose && <NewAppInline onCreated={api.close} />}
            {live && look.spinner && (
              <span className="claude-left-peek-wait" role="status" aria-label="Loading">
                <span className="claude-left-peek-spin" aria-hidden="true" />
              </span>
            )}
            {live && look.still && still !== null && (
              <img className="claude-left-peek-still" src={still} alt="" draggable={false} onError={() => setStillFailed(still)} />
            )}
            {live && src !== null && (
              <PeekFrame key={src + "#" + frameGen} src={src} title={title} frameRef={frameRef} onLoad={onFrameLoad} noSide />
            )}
            {live && searchHome !== null && <div ref={setResultsEl} className="claude-left-peek-results" hidden={topStep?.kind !== "results"} />}
          </div>
        </>
        );
      }}
    </DoorCard>
  );
}

/** THE HOME CARD'S SEARCH BOX: Home's own file search (FilesSearch — the
 *  same ranking, keys and rows), the box here in the head, its results in
 *  `resultsHost` over the listing. Its own index poll, as Home's page has
 *  (SearchWidget `useSearchHost`), only while a query is live; no `?q=`
 *  carried in (the page's address is not this card's). */
function CardSearch({
  home,
  resultsHost,
  onActive,
  onInput,
  onGo,
  clearKey,
  boxRef,
}: {
  home: string;
  resultsHost: HTMLElement | null;
  onActive: (active: boolean) => void;
  onInput: (value: string) => void;
  onGo: (fsPath: string) => void;
  clearKey: number;
  boxRef: MutableRefObject<HTMLDivElement | null>;
}) {
  const [active, setActive] = useState(false);
  const [nonce, setNonce] = useState(0);
  const indexScan = useIndexStatus(active, nonce);
  const changed = useCallback(
    (a: boolean) => {
      setActive(a);
      onActive(a);
    },
    [onActive],
  );
  // The box going (the card's fade ran out) takes its results with it.
  useEffect(() => () => onActive(false), [onActive]);
  return (
    <div className="claude-left-peek-search" ref={boxRef} onInput={(e) => onInput((e.target as HTMLInputElement).value ?? "")}>
      <FilesSearch
        home={home}
        initialQuery=""
        indexScan={indexScan}
        onActiveChange={changed}
        onScanRequested={() => setNonce((n) => n + 1)}
        autoFocus={false}
        resultsHost={resultsHost}
        onGo={onGo}
        clearKey={clearKey}
      />
    </div>
  );
}
