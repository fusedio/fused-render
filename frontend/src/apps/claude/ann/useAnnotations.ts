// THE COORDINATOR (T's `renderAnn` plus everything that calls it).
//
// One hook, and it is the ONLY thing in this subsystem that knows all of the
// pieces: the store, the mode machine, the target, the layer, the six listeners
// and the composer. Everything else takes what it needs as arguments, which is
// what makes each piece testable on its own — and what keeps this file the one
// place where "which layout are we in" is answered.
//
// The integrator wires the seams this returns; `README.md` lists them.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { ParamsStore } from "../params/store";
import { capturePaneBitmap, encodeShot, type CaptureOptions } from "../shots/capture";
import { caveatsOf } from "../shots/dom-capture";
import { viewSigAcross } from "../shots/view-sig";
import type { CaptureResult } from "../shots/types";
import { chipsOf, type AnnChipItem } from "./AnnChips";
import {
  buildToolNode,
  closeComposer as closePop,
  createToolDoors,
  dismissesComposer,
  isOpen,
  openComposer as openPop,
  openEditor as openEd,
  paintTool,
  toolFromClick,
  unportalPop,
  type AnnPopoverHandlers,
  type PlacePopOptions,
} from "./AnnPopover";
import { barFit, createBarPush, paintBar } from "./AnnBar";
import { chipEditXY, clockOf, labelFor, pageXY, rectOf } from "./geometry";
import { createRenderQueue, createXOLayer, hideHl, injectLayer, paintPins, pinSpotOf } from "./layer";
import {
  createAnnMode,
  escapeAction,
  isDoneChord,
  walkthroughOwns,
  type AnnModeMachine,
  type AnnSendRefusal,
} from "./mode";
import {
  applyOverview,
  badgesFromSpots,
  overviewFor,
  spotsFor,
  type AnnMark,
  type OverviewResult,
} from "./overview";
import { createNodeAtAsker, createNodeAtLookups, type NodeAtLookups } from "./node-at";
import { createPageShots, staleLettersNote, type PageShots } from "./page-shots";
import { createAnnStore, hasSendable, isSendableNow, pageStamp, type AnnStore } from "./store";
import { createAnnTarget, type AnnTarget } from "./target";
import { wireTarget } from "./wire-target";
import { noteOnPage, splitByPage } from "./pages";
import {
  ANN_OFFSCREEN_AFTER_PICTURE,
  ANN_OFFSCREEN_OTHER_PAGE,
  ANN_OFFSCREEN_PAGE_CAP,
  ANN_PAGE_PICTURES_MAX,
  PAGE_SHOT_BUDGET_MS,
  ANN_TARGET_POLL_MS,
  type AnnAnchor,
  type AnnLayout,
  type AnnMode,
  type AnnPage,
  type AnnRecorder,
  type AnnTool,
  type Annotation,
} from "./types";

export interface UseAnnotationsOptions {
  params: ParamsStore;
  /** `chat_only=1` — the pane belongs to the host. */
  hosted: boolean;
  /** `enterNoPane` has run. */
  noPane: boolean;
  /** design.md §2's prop: the host's marked iframe. Replaces T's
   *  `window.parent.document.querySelector`, so nothing here reaches into a
   *  parent document. Omitted in the split layout, where the pane marks its own
   *  frame and this document's own `querySelector` finds it. */
  annotateTarget?: () => HTMLIFrameElement | null;
  /** The parent document for the cross-origin overlay, which is the ONE thing
   *  that genuinely has to live over there (the frame's box is in the host's
   *  layout). Same origin: it marked the frame for us. Omitted → no XO overlay,
   *  which is the honest degradation. */
  parentDocument?: () => Document | null;
  /**
   * THE PAGE THE TARGET SHOWS, for a chat that marks pages it does not own
   * (the workspace panel's chat, SPEC §56 WS-55). Its PRESENCE turns pages on:
   * every new note is stamped with the page it was made on, and pins, the
   * chip's editor placement and the send's badges only ever consider notes of
   * the page on screen (`ann/pages`). Omitted — every other host — nothing
   * changes.
   */
  page?: () => AnnPage | null;
  /**
   * With `page`: the chat the notes go to, for the mode bar's dim "→ <title>"
   * after its sentence (SPEC §56 WS-55) — the chat's task title, "New chat"
   * before it has a session, null when it has none to name. Read live on every
   * paint; absent, the bar has no such node at all.
   */
  destination?: () => string | null;
  /** Where the split layout's parked composer lives when it has no point to aim
   *  at (T:7291 — the chat column). */
  composerHome?: () => Element | null;
  /** T:7720 — `activeRun || !sending`. */
  canSend(): boolean;
  /** T:8487 `annAutoSubmit` — AND IT ANSWERS whether the message actually went
   *  (`AnnModeDeps.autoSubmit`). A `false` keeps ✓ Done's round armed rather
   *  than stranding it as chips. */
  autoSubmit(): boolean;
  /** ✓ Done could not send — say so where the reader is looking. The mode is
   *  held open either way; this is only the sentence. */
  onSendRefused?(why: AnnSendRefusal): void;
  /** T:6867 — the nav lock's effect: `.chat-root.annlock`, `#back.disabled`,
   *  and the composer's block state. */
  onLock?(locked: boolean): void;
  /** T:8447's strip effect: the Comment, Annotate and Screenshot seats are
   *  HIDDEN, not disabled, when there is nothing to annotate. */
  onCapableChange?(capable: boolean): void;
  /** T:7670 — the ONE tab-share prompt an armed cross-origin target needs, and
   *  only when the native screen shot is unavailable. */
  onXOArm?(): void;
  /** The voice recorder (`ann/rec*`). */
  recorder?: () => AnnRecorder | null;
  /**
   * T:7952 / 7972 — WHO WRITES THE MARK while a walkthrough owns the click.
   *
   * `ann/rec.ts` mints the id and the `t` stamp the transcript is matched
   * against (`assignWords` keys on both), so where a recorder is wired the note
   * must be ITS write and not ours: otherwise `annRecAssign` looks up ids that
   * never existed and a spoken walkthrough lands as N wordless notes. Both
   * return the id they wrote — `null` means "not mine" and the store write
   * below stands in, which is what keeps this hook whole with no recorder at
   * all.
   */
  recMark?: (anchor: AnnAnchor) => string | null;
  recMarkPoint?: (
    clientX: number,
    clientY: number,
    win: Window | null,
    nearPath?: string,
  ) => string | null;
  /** T:15959 — the shot viewer claims Escape first. */
  viewerOpen?(): boolean;
  /** Injected in tests. */
  now?(): number;
  raf?(cb: () => void): void;
  document?: Document;
}

export interface AnnotationsApi {
  annotations: readonly Annotation[];
  mode: AnnMode;
  /**
   * T:6543 `annOn` — armed, and nothing else. NOT `mode !== "off"`: those two
   * agree everywhere except the settle, where a walkthrough that is still
   * transcribing keeps `mode` at "transcribing" after Esc has already taken
   * the reader out of the mode. Whoever draws the Comment seat wants THIS bit
   * (T:7653-7660 toggles `.on`, `aria-pressed` and `disabled` off `annOn`),
   * and whoever asks "is a walkthrough still working" wants `mode`.
   */
  armed: boolean;
  tool: AnnTool;
  /** T:6864 `annNavLocked`. */
  locked: boolean;
  /** T:6122 `annCapable` — whether the seats show at all. */
  capable: boolean;
  layout: AnnLayout;
  /** The chips for the attachment tray's `children`. */
  chips: AnnChipItem[];

  /** The strip's Comment seat: arm from rest, ✓ Done while armed, inert while a
   *  walkthrough records (T:7695). */
  onCommentSeat(): void;
  arm(): void;
  done(): Promise<void>;
  discard(): void;
  setTool(t: AnnTool): void;
  editNote(note: Annotation): void;
  removeNote(note: Annotation): void;

  /** T:15982 — bound on BOTH documents; the frame side is re-attached per load. */
  onEscape(e: KeyboardEvent): void;
  /** ⌘↩ / Ctrl+↩ — ✓ Done from the keyboard. Bound wherever `onEscape` is, and
   *  for the same reason: the round is worked with focus in the FRAME as often
   *  as in the chat. */
  onDoneChord(e: KeyboardEvent): void;
  /**
   * IS THERE A ROUND TO SEND, ASKED OF THE STORE AND NOT OF A RENDER.
   *
   * `chips` is React state and answers the same question one commit LATE, which
   * is the whole of the ⌘↩ bug: ✓ Done commits the open card and asks for the
   * send inside one microtask, so the composer's own `hasAttachments` snapshot
   * — taken at the last paint, before that note existed — still said the
   * message carried nothing and the send refused (Akshil, 2026-09-17). Stable
   * for the life of the mount, so a closure that captured it is never stale.
   */
  hasSendable(): boolean;
  /** `useNarrowView`'s `onArriveChat`. */
  arriveNarrowChat(): void;
  /** `useNarrowView`'s `onRemeasure` and `useSplit`'s `onDragTick`. */
  remeasure(): void;
  /** `AppPane`'s `onFrameLoad`. */
  onFrameLoad(frame: HTMLIFrameElement): void;
  /** `AppPane`'s `frameRef`, split layout. */
  bindStage(stage: HTMLElement | null): void;
  /** `AnnPins`' `onBind`. */
  bindPins(bind: { pins: HTMLElement; hl: HTMLElement; stage: HTMLElement } | null): void;
  /** `AnnBar`'s `barRef`. */
  bindBar(bar: HTMLElement | null): void;
  /** `AnnPopover`'s `popRef`. */
  bindPop(pop: HTMLElement | null): void;
  /** `AnnPopover`'s three handlers. They belong to the coordinator and not to
   *  the integrator because all three read the DRAFT — which anchor this card is
   *  about, or which note it is editing — and that is this hook's own state
   *  (T:7416 commit, T:7443 close, T:7409 delete). */
  popHandlers: AnnPopoverHandlers;

  /** `enterNoPane` steps 1a / 1b / 2 / 5. */
  clearAnnotations(): void;
  render(): void;
  setMode(on: boolean): void;
  rescueComposer(): void;
  /**
   * THE CHAT ON SCREEN IS LEFT IN PLACE for another (the chat's own ← Chats or
   * a recent row, or its `session_id` moved under it): its notes are ITS, so
   * its unsent ones are handed back and leave this mount's list, and its round
   * ends — the card closed, a live walkthrough keep-only stopped (`forceOff`,
   * never transcribed or sent into the next chat). Writes no param: where the
   * notes are kept, and the `annotations`/`annmode` the next chat starts with,
   * are the caller's.
   */
  stow(): Annotation[];
  /** …and the chat now on screen's notes, read from the params. */
  reload(): void;
  /** The host says the page on screen moved (`pageSignal`): read it NOW, so
   *  the switch is counted (`page-shots` epoch) even when it is undone before
   *  the next look (A → B → A), and the chips follow at once. */
  seePage(): void;

  /** The send path: stamp the letters, take the ONE badged picture, fold the
   *  result back into the notes. Returns the notes to put on the wire. */
  overviewForSend(opts?: CaptureOptions): Promise<{
    notes: Annotation[];
    overview: OverviewResult | null;
    /** The page `overview` is a picture of, where this chat has pages. */
    page?: AnnPage | null;
    /** One kept picture per OTHER page whose notes ride this message (SPEC §56
     *  WS-56), lettered now from the bitmap taken while its notes were made. */
    others?: PageOverview[];
    /** Which view of `page` the overview is of (`shots/view-sig`), read at
     *  its capture; absent when it could not be read (D1575). */
    viewSig?: string;
  }>;
  markSent(notes: readonly Annotation[]): void;
  unmarkSent(notes: readonly Annotation[]): void;
  /** T:10608 — a run that carried notes finished cleanly. */
  resolveSent(): void;

  /** Escape hatches for the recorder module (`ann/rec*`). */
  store: AnnStore;
  machine: AnnModeMachine;
  target: AnnTarget;
  /** T:7952 / 7972 — the store's own mark writers, the fallback for a click
   *  with no recorder behind it. UNSTAMPED: `t` is the recording clock's, and
   *  where a recording owns the click it owns the write too (`recMark`). */
  mark(anchor: AnnAnchor): Annotation;
  markPoint(clientX: number, clientY: number, win: Window | null, nearPath?: string): Annotation;
  /** The live clock text the bar mirrors (`m:ss · N`). */
  setClock(text: string): void;
}

/** A page that is not on screen, with the picture kept of it. */
export interface PageOverview {
  page: string;
  label: string | null;
  path: string | null;
  /** The page's kind and a file's view (`Annotation.pageKind`/`pageMode`),
   *  so the picture is named as the wire names its page. */
  kind: string | null;
  mode: string | null;
  capture: CaptureResult;
  /** Which view of the page the kept picture is of (`shots/view-sig`). */
  viewSig: string | null;
}

/**
 * THE OTHER PAGES' PICTURES (SPEC §56 WS-56): each page in `elsewhere` (its
 * notes, already lettered) is lettered onto the picture kept of it, newest
 * notes first, while the message has a seat left. The page on screen's own
 * picture (`live`) takes the first seat only when it came back WITH an image
 * (review, PR #2616): a failed capture leaves its seat to a kept one. A page
 * with no kept picture, or whose encode fails, says why no picture shows it;
 * one beyond the cap says that. `encode` is a test seam.
 */
export async function pictureOtherPages(
  elsewhere: ReadonlyMap<string, readonly Annotation[]>,
  kept: Pick<PageShots, "get" | "lease"> | null,
  live: OverviewResult | null,
  encode: typeof encodeShot = encodeShot,
): Promise<{ marks: Record<string, AnnMark>; others: PageOverview[] }> {
  let pictured = live?.capture.blob ? 1 : 0;
  const marks: Record<string, AnnMark> = {};
  const others: PageOverview[] = [];
  const newest = (g: readonly Annotation[]) => Math.max(...g.map((n) => n.createdAt || 0));
  const groups = [...elsewhere.entries()].sort((x, y) => newest(y[1]) - newest(x[1]));
  for (const [key, group] of groups) {
    const say = (why: string) => {
      for (const n of group) marks[n.id] = why;
    };
    if (!kept?.get(key)) {
      say(ANN_OFFSCREEN_OTHER_PAGE);
      continue;
    }
    if (pictured >= ANN_PAGE_PICTURES_MAX) {
      say(ANN_OFFSCREEN_PAGE_CAP);
      continue;
    }
    // HELD while it is encoded: a newer picture of that page landing during
    // the await must not free the bitmap under the encoder.
    const lease = kept.lease(key);
    if (!lease) {
      say(ANN_OFFSCREEN_OTHER_PAGE);
      continue;
    }
    const shot = lease.shot;
    const { badges, marks: spotMarks } = badgesFromSpots(group, shot.spots, ANN_OFFSCREEN_AFTER_PICTURE);
    const stale = staleLettersNote(shot, group);
    let capture: CaptureResult | null = null;
    try {
      capture = await encode(shot.pane, shot.via, stale ? [...shot.caveats, stale] : shot.caveats, badges);
    } catch {
      capture = null; // an encode that threw is a page with no picture
    } finally {
      lease.done();
    }
    if (!capture || !capture.blob) {
      say(ANN_OFFSCREEN_OTHER_PAGE);
      continue;
    }
    pictured += 1;
    Object.assign(marks, spotMarks);
    others.push({
      page: key,
      label: group[0]?.pageLabel ?? null,
      path: group[0]?.pagePath ?? null,
      kind: group[0]?.pageKind ?? null,
      mode: group[0]?.pageMode ?? null,
      capture,
      viewSig: shot.viewSig ?? null,
    });
  }
  return { marks, others };
}

export function useAnnotations(opts: UseAnnotationsOptions): AnnotationsApi {
  // A DOCUMENT WE CANNOT BUILD NODES IN IS NO DOCUMENT. The bar, the card and
  // the picker are imperative nodes and every one of them starts with a
  // `createElement`; a host that has a `document` global without one (a
  // renderer with no DOM, a server pass) is the "no layer" case, which every
  // path below already answers for — and answering it HERE is what keeps that
  // answer in one place instead of nine null checks.
  const hostDoc = opts.document ?? (typeof document !== "undefined" ? document : null);
  const ownDoc = hostDoc && typeof hostDoc.createElement === "function" ? hostDoc : null;
  // MEMOIZED, and that is load-bearing rather than tidy: `now` is a dependency
  // of the store below, and `() => Date.now()` is a NEW function on every render
  // — so the store was rebuilt per render, re-hydrating from the `annotations`
  // param and undoing every write the param had not coalesced yet. A cleared
  // list came straight back.
  const nowOpt = opts.now;
  const now = useMemo(() => nowOpt ?? (() => Date.now()), [nowOpt]);

  // THE PAGE ON SCREEN (`opts.page`), read live through a ref: the store is
  // built once and stamps every note it is handed, and the paint asks on every
  // frame — neither may hold a getter from a render that has gone.
  const pageOpt = useRef(opts.page);
  pageOpt.current = opts.page;
  /** Every change of the page on screen this chat has seen, counted: a kept
   *  picture whose capture saw the page move at all is not kept, even when
   *  the page is back by the end (A → B → A: `ann/page-shots`). */
  const pageSeen = useRef<{ key: string | null; epoch: number }>({ key: null, epoch: 0 });
  const pageNow = useCallback((): AnnPage | null => {
    let p: AnnPage | null;
    try {
      p = pageOpt.current?.() ?? null;
    } catch {
      p = null; // a host lookup that threw is "no page"
    }
    const seen = pageSeen.current;
    const key = p?.key ?? null;
    if (key !== seen.key) {
      seen.key = key;
      seen.epoch += 1;
    }
    return p;
  }, []);
  /** Whether this chat has pages at all, and the key of the one on screen. */
  const pageState = useCallback(
    (): { paged: boolean; current: string | null } => ({
      paged: !!pageOpt.current,
      current: pageNow()?.key ?? null,
    }),
    [pageNow],
  );

  // ── the pieces, built once ───────────────────────────────────────────────
  const store = useMemo(
    () => createAnnStore({ params: opts.params, hosted: opts.hosted, now, page: pageNow }),
    // Rebuilding the store would drop the round and the list; the params store
    // and the layout are fixed for the life of a mount.
    [opts.params, opts.hosted, now, pageNow],
  );

  const [list, setList] = useState<readonly Annotation[]>(() => store.list());
  const [mode, setMode] = useState<AnnMode>("off");
  /** `annOn` on its own, because `mode` cannot always answer for it — see the
   *  `onLock` handler below for the one window where the two disagree. */
  const [armed, setArmed] = useState(false);
  const [tool, setToolState] = useState<AnnTool>("element");
  const [locked, setLocked] = useState(false);
  const [capable, setCapable] = useState(true);
  /** The page on screen, as the CHIPS last saw it (a chip of another page's
   *  note names that page). State, because the chips are React's; the paint
   *  reads the live answer itself. */
  const [pageKey, setPageKey] = useState<string | null>(() => pageNow()?.key ?? null);
  const clock = useRef("");

  // The live nodes. Refs rather than state: they are written by DOM callbacks
  // and read by the paint, and a re-render for each would be a render per frame
  // of a scroll.
  const layerRef = useRef<{
    pins: Element | null;
    hl: HTMLElement | null;
    bar: HTMLElement | null;
    stage: Element | null;
    root: ShadowRoot | null;
  }>({ pins: null, hl: null, bar: null, stage: null, root: null });
  const splitPins = useRef<{ pins: HTMLElement; hl: HTMLElement; stage: HTMLElement } | null>(null);
  const splitBar = useRef<HTMLElement | null>(null);
  const popRef = useRef<HTMLElement | null>(null);
  /** The open card's new note: its anchor and, with pages, the page it was
   *  opened on (`pageStamp`) — never the page on screen when it is saved. */
  const draft = useRef<(AnnAnchor & Partial<Annotation>) | null>(null);
  const editing = useRef<string | null>(null);
  const liveOpts = useRef(opts);
  liveOpts.current = opts;
  const machineRef = useRef<AnnModeMachine | null>(null);
  const targetRef = useRef<AnnTarget | null>(null);
  /**
   * THIS INSTANCE, as a token on what it puts on a page SHARED with others
   * (the foreign posture: the workspace panel keeps several chats mounted and
   * they take turns on the active tab's frame). The layer host and the bar's
   * margin are claimed with it, so a kept-hidden chat's late release leaves
   * the shown chat's alone. Only with `page`: every other host has one
   * instance per frame and claims nothing (`ann/target` `shared`).
   */
  const [shareToken] = useState<object | undefined>(() => (opts.page ? {} : undefined));
  const barPush = useRef<((doc: Document | null) => void) | null>(null);
  if (!barPush.current) barPush.current = createBarPush(shareToken);
  /** Which document the PAINT last asked to be pushed down — the answer the
   *  hand-back replays once the photograph has been taken. */
  const barWant = useRef<Document | null>(null);
  /** How many captures are in flight — a send's (`overviewForSend`) or a kept
   *  page picture's (`ann/page-shots`): the bar's margin waits for all of them. */
  const shotHold = useRef(0);
  /** A SEND is building its pictures: a kept page picture waits its turn
   *  rather than photograph the pane the send is photographing. */
  const sendHold = useRef(0);
  /** The pictures kept per page (WS-56), only for a chat that has pages. */
  const pageShots = useRef<PageShots | null>(null);
  /** The canvas node under each new canvas note's click (`ann/node-at`), only
   *  for a chat that has pages: a canvas is marked only in that posture. */
  const nodeAt = useRef<NodeAtLookups | null>(null);
  const ownWin = ownDoc?.defaultView ?? null;
  if (!nodeAt.current && opts.page && ownWin) {
    const asker = createNodeAtAsker({ win: ownWin });
    nodeAt.current = createNodeAtLookups({
      store,
      now,
      ask: (doc, x, y) => asker.ask(doc, x, y),
      // The canvas page on screen, over its cross-origin workbench frame:
      // the overlay's spots are in that frame's box.
      where: () => {
        const p = pageNow();
        const t = targetRef.current;
        if (!p || p.kind !== "canvas" || !t || !t.xo()) return null;
        const frame = t.frame();
        const doc = frame?.ownerDocument ?? null;
        return frame && doc ? { page: p.key, doc, frame } : null;
      },
    });
  }
  /**
   * THE MARGIN OUTLIVES THE DISARM FOR AS LONG AS A CAPTURE IS IN FLIGHT
   * (Bugbot, PR #1074).
   *
   * `createBarPush` pushes the hosted document down by the bar's 43px while the
   * bar shows, and a point note's coordinates are PAGE coordinates read with
   * that margin applied. ✓ Done starts its send WITHOUT waiting and disarms
   * immediately, so the repaint handed the margin back before the send's capture
   * photographed the pane: the content moved up by a bar's height between the
   * coordinates and the picture, and every badge on the overview landed about
   * one bar-height off. (The composer's own Send never disarms first, which is
   * why only Done skewed.)
   *
   * The photograph has to be of the pane the notes were MEASURED against, so the
   * hand-back waits rather than the disarm being reordered — one rule that holds
   * whichever door started the send, and for a bar that goes away or a target
   * that changes mid-capture too. A push to a real document is never delayed:
   * the skew is the margin going AWAY under a capture, and a document arriving
   * means the bar is appearing, which no capture is riding yet.
   */
  const pushBar = useCallback((doc: Document | null) => {
    barWant.current = doc;
    if (doc === null && shotHold.current > 0) return;
    barPush.current?.(doc);
  }, []);

  // The bar's destination, as a paint field — nothing at all without a getter.
  const destPaint = useCallback((): { destination?: string | null } => {
    const get = liveOpts.current.destination;
    if (!get) return {};
    try {
      return { destination: get() };
    } catch {
      return {};
    }
  }, []);

  // ESCAPE AND ⌘↩ IN THE TAB PAGE'S OWN DOCUMENT (foreign posture, SPEC §56
  // WS-55). A keydown does not cross a frame boundary: the chat's document hears
  // its own, `wire-target` hears the marked frame's — and a cross-origin target
  // (canvas), or focus in the tab page's own chrome outside that frame, is heard
  // by nobody. So the SAME two claimants are bound once more on the document
  // that OWNS the target frame, capture phase. ONE stable listener and ONE
  // record of where it stands: moving to another document removes it from the
  // old one first, and re-binding the same document is the no-op
  // `addEventListener` makes of a repeated listener. Both claimants already
  // answer only an armed round, so an idle press is nobody's here.
  const ownerKeys = useRef<{ doc: Document; fn: (e: Event) => void } | null>(null);
  const ownerKeyFn = useRef((e: Event) => {
    onEscapeRef.current(e as KeyboardEvent);
    onDoneChordRef.current(e as KeyboardEvent);
  });
  const bindOwnerKeys = useCallback((doc: Document | null) => {
    const cur = ownerKeys.current;
    if (cur && cur.doc === doc) return;
    if (cur) {
      try {
        cur.doc.removeEventListener("keydown", cur.fn, true);
      } catch {
        /* the old document went first */
      }
      ownerKeys.current = null;
    }
    if (!doc) return;
    try {
      doc.removeEventListener("keydown", ownerKeyFn.current, true);
      doc.addEventListener("keydown", ownerKeyFn.current, true);
      ownerKeys.current = { doc, fn: ownerKeyFn.current };
    } catch {
      /* a document we cannot reach is "no owner keys" */
    }
  }, []);
  useEffect(() => () => bindOwnerKeys(null), [bindOwnerKeys]);

  // The picker: ONE imperative node for the life of the mount, because it rides
  // the bar into the app's document (T:6860).
  const toolNode = useRef<HTMLElement | null>(null);
  if (!toolNode.current && ownDoc) toolNode.current = buildToolNode(ownDoc);
  const onPickerClick = useRef((e: Event) => {
    const t = toolFromClick(e);
    if (t) setToolNow(t);
  });
  const doors = useRef(createToolDoors(() => toolNode.current));

  const setToolNow = useCallback((t: AnnTool) => {
    setToolState(t);
    if (toolNode.current) paintTool(toolNode.current, t);
  }, []);

  // ── the composer's placement contract ────────────────────────────────────
  const placeOpts = useCallback((): PlacePopOptions | null => {
    const pop = popRef.current;
    if (!pop || !ownDoc) return null;
    return {
      pop,
      stage: layerRef.current.stage as { clientWidth: number; clientHeight: number } | null,
      root: layerRef.current.root,
      hosted: liveOpts.current.hosted,
      ownDoc,
      home: liveOpts.current.composerHome ?? (() => ownDoc.body),
      // THE SPLIT LAYOUT'S STAGE NODE, and it is what makes the placement
      // coordinates mean what they say. `placePop`'s left/top are FRAMED
      // VIEWPORT pixels; parked in the chat column the card's containing block
      // is `.c-chat` (`position: relative`), so a note on an element near the
      // top of the pane opened a card over the strip's own buttons instead of
      // beside the element (QA round 2, item 3). Hosted and XO solve this by
      // portaling into the layer; split has no shadow root to portal into, so
      // the card moves into the pane's view box — the very element `AnnPins`
      // puts the pins and the ring in, i.e. the box those coordinates are
      // measured against.
      stageEl: () => (liveOpts.current.hosted ? null : (splitPins.current?.stage ?? null)),
    };
  }, [ownDoc]);

  const composerOpen = useCallback(() => isOpen(popRef.current), []);
  const closeComposer = useCallback(() => {
    const o = placeOpts();
    draft.current = null;
    editing.current = null;
    if (o) closePop(o);
  }, [placeOpts]);

  // ── the paint ────────────────────────────────────────────────────────────
  const queue = useRef<{ queue: () => void; dispose: () => void } | null>(null);

  const render = useCallback(() => {
    const target = targetRef.current;
    const machine = machineRef.current;
    if (!target || !machine || !ownDoc) return;
    // T:6874 — `renderAnn` ends in `annNavLock()`. Asserted FIRST here so the
    // `noPane` early return below cannot skip it: the lock is derived, and a
    // lock left on is a chat the reader has no way to leave.
    machine.relock();
    // No pane and not hosted: the notes point at a document this target does not
    // have, so there are no pins and no ring — but the CHIPS are still the
    // payload of a message this chat can send, and the attached pictures have
    // nothing to do with a pane at all (T:6875). The chip row is React's, so it
    // needs nothing here beyond the list it already subscribes to.
    if (liveOpts.current.noPane && !liveOpts.current.hosted) {
      layerRef.current = { pins: null, hl: null, bar: null, stage: null, root: null };
      pushBar(null);
      return;
    }
    target.sync();
    if (liveOpts.current.page) {
      let owner: Document | null = null;
      try {
        owner = target.frame()?.ownerDocument ?? null;
      } catch {
        owner = null;
      }
      bindOwnerKeys(owner);
    }
    const bar = layerRef.current.bar ?? splitBar.current;
    if (bar) {
      // A bar in ANOTHER document pushes that document down while it shows; a
      // bar that went away hands the margin back (Bugbot, PR #1008).
      const hostedDoc =
        bar.ownerDocument !== ownDoc && !target.xo() ? bar.ownerDocument : null;
      const show = machine.mode() === "comment" || machine.mode() === "recording";
      pushBar(show ? hostedDoc : null);
      paintBar(bar, {
        mode: machine.mode(),
        clock: clock.current,
        picker: target.xo() ? null : toolNode.current,
        onPickerClick: onPickerClick.current,
        ownDoc,
        ...destPaint(),
      });
    } else {
      pushBar(null);
    }
    const doc = target.doc();
    // ONE reading of the page per paint, so every pin of this frame is judged
    // against the same page (SPEC §56 WS-55).
    const pg = pageState();
    if (pg.paged) setPageKey(pg.current);
    paintPins({
      pins: layerRef.current.pins,
      stage: layerRef.current.stage as { clientWidth: number; clientHeight: number } | null,
      armed: machine.armed(),
      list: store.list(),
      roundStart: store.roundStart(),
      doc,
      xo: target.xo(),
      resolve: (c, d) => store.resolve(c, d),
      onPinClick: (c, left, top) => openEditorAt(c, left, top),
      ...(pg.paged ? { onPage: (c: Annotation) => noteOnPage(c, pg.current, true) } : {}),
    });
    // THE LOAN CHECK (T:6132): the composer, while portaled, is a node we LENT
    // to that document — and this is the one place that can notice the loan has
    // gone bad. A live reload replaces the document, the shell's mode switch
    // moves the mark, an unmarked pane leaves no layer at all. In every one of
    // those the root we handed the card to is not the root we just resolved.
    // Close it, which also brings it home: a close DROPS the draft, and that is
    // the honest outcome rather than a bug — the anchor the half-typed note
    // pointed at went with the document.
    const pop = popRef.current;
    if (pop && pop.ownerDocument !== ownDoc && pop.getRootNode() !== layerRef.current.root) {
      closeComposer();
    }
  }, [ownDoc, store, closeComposer, pushBar, pageState, bindOwnerKeys, destPaint]);
  const renderRef = useRef(render);
  renderRef.current = render;
  if (!queue.current) {
    queue.current = createRenderQueue(() => renderRef.current(), opts.raf);
  }

  // ── the composer's two doors ─────────────────────────────────────────────
  const openComposerAt = useCallback(
    (x: number, y: number, anchor: AnnAnchor) => {
      const o = placeOpts();
      if (!o) return;
      // THE DRAFT KNOWS ITS PAGE FROM THE START (review, PR #2616): a chip of
      // another page pressed with this card open puts THAT page on screen,
      // and stamping at save time gave the note page B's identity with page
      // A's anchor.
      draft.current = pageOpt.current ? { ...anchor, ...pageStamp(pageNow()) } : anchor;
      editing.current = null;
      openPop(anchor, x, y, o);
    },
    [placeOpts, pageNow],
  );

  const openEditorAt = useCallback(
    (note: Annotation, x: number | null, y: number | null) => {
      const o = placeOpts();
      if (!o) return;
      // TOGGLE: clicking the same note's marker while its editor is open closes
      // it (T:7367).
      if (editing.current === note.id && composerOpen()) {
        closeComposer();
        return;
      }
      draft.current = null;
      editing.current = note.id;
      openEd(note, x, y, o);
    },
    [placeOpts, composerOpen, closeComposer],
  );

  /** T:7416 `annCommit` — the ONE commit path, the Enter key's. */
  const commit = useCallback(
    (text: string) => {
      if (text && draft.current) store.add({ content: text, ...draft.current });
      else if (text && editing.current) store.edit(editing.current, text);
      closeComposer();
    },
    [store, closeComposer],
  );

  const commitRef = useRef(commit);
  commitRef.current = commit;
  const closeRef = useRef(closeComposer);
  closeRef.current = closeComposer;

  const commitDraft = useCallback(() => {
    const pop = popRef.current;
    const ta = pop && (pop.querySelector("textarea") as HTMLTextAreaElement | null);
    const text = ta ? ta.value.trim() : "";
    if (text) commit(text);
  }, [commit]);

  /**
   * The card's three buttons, as ONE stable object: the node is built once per
   * mount (`AnnPopover`) and reads its handlers through the component's own ref,
   * so these must not be rebuilt per render — and each of the three is a read of
   * a ref, so none of them ever needs to be.
   */
  const popHandlers = useRef<AnnPopoverHandlers>({
    commit: (text) => commitRef.current(text),
    close: () => closeRef.current(),
    del: () => {
      const id = editing.current;
      closeRef.current();
      if (id) store.remove(id);
    },
    // ⌘↩ IN THE CARD. Nothing is committed here first: `done()` is the one
    // writer that commits the open draft and it re-reads the textarea itself
    // (`commitDraft`), so a second commit on this path would be a second
    // chance for the two to disagree about what an empty card is.
    doneRound: () => void machineRef.current?.done(),
  });

  // ── the mode machine ─────────────────────────────────────────────────────
  if (!machineRef.current) {
    machineRef.current = createAnnMode({
      store,
      capable: () => targetRef.current?.capable() ?? false,
      recorder: () => liveOpts.current.recorder?.() ?? null,
      render: () => renderRef.current(),
      onLock: (l) => {
        setLocked(l);
        // AND `annOn` ITSELF, off the same signal. `mode()` collapses "armed"
        // and "a walkthrough is settling" into one value, and the two come
        // apart in exactly one window: Esc during Stopping…/Transcribing…
        // disarms (`escape` → `set(false)`) while the recorder keeps settling,
        // so `mode()` still reads "transcribing" and `announce()` sees no
        // change to publish. Every reader that asked `mode !== "off"` then
        // believed a mode the user had already left.
        //
        // This handler is the right seam for it: `set()` always ends in
        // `deps.onLock(locked())` and `relock()` re-asserts it on every
        // repaint, so `armed` cannot drift from the machine the way a second
        // subscription keyed on the mode would.
        setArmed(machineRef.current?.armed() ?? false);
        liveOpts.current.onLock?.(l);
      },
      onToolVisible: (show) => (show ? doors.current.show() : doors.current.hide()),
      composerOpen: () => isOpen(popRef.current),
      composerText: () => {
        const ta = popRef.current?.querySelector("textarea") as HTMLTextAreaElement | null;
        return ta ? ta.value : "";
      },
      commitDraft: () => commitDraft(),
      closeComposer: () => closeComposer(),
      hideHl: () => hideHl(layerRef.current.hl),
      autoSubmit: () => liveOpts.current.autoSubmit(),
      onSendRefused: (why) => liveOpts.current.onSendRefused?.(why),
      canSend: () => liveOpts.current.canSend(),
      xo: () => targetRef.current?.xo() ?? false,
      onXOArm: () => liveOpts.current.onXOArm?.(),
      now,
      // A chat with pages (the foreign posture, SPEC §56 WS-55) passes through
      // pages with nothing to mark: the round pauses there, it does not end.
      ...(opts.page ? { pausesWithoutTarget: true } : {}),
    });
  }
  const machine = machineRef.current;

  // ── the target ───────────────────────────────────────────────────────────
  if (!targetRef.current) {
    // ONE overlay for the life of the mount, its frame and its host document
    // re-read on every resolve: the mark moves between the frames the shell
    // keeps mounted, and rebuilding the layer per resolve would drop its host
    // and flash a new overlay on every poll.
    const xo = createXOLayer({
      frame: () => targetRef.current?.frame() ?? null,
      parentDoc: () => liveOpts.current.parentDocument?.() ?? null,
      bar: barHandlers(),
      onPoint: (x, y) => onXOPoint(x, y),
      armed: () => machineRef.current?.armed() ?? false,
    });
    targetRef.current = createAnnTarget({
      hosted: opts.hosted,
      noPane: () => liveOpts.current.noPane,
      markedFrame: opts.annotateTarget,
      queueRender: () => queue.current?.queue(),
      render: () => renderRef.current(),
      wireDoc: (doc) =>
        wireTarget(doc, {
          armed: () => machineRef.current?.armed() ?? false,
          recording: () => liveOpts.current.recorder?.()?.recording() ?? false,
          // THE SETTLE IS NOT COMMENT MODE. `armed()` stays true through
          // Stopping…/Transcribing… (the transcription is this chat's) while
          // the recorder's own flag is already down, so without this the
          // in-frame handlers read the settle as a typed round: the click was
          // swallowed and a composer opened under a hidden bar (Bugbot,
          // PR #1074).
          settling: () => {
            const m = machineRef.current?.mode();
            return m === "settling" || m === "transcribing";
          },
          tool: () => toolRef.current,
          composerOpen: () => isOpen(popRef.current),
          hl: () => layerRef.current.hl,
          onEscape: (e) => onEscapeRef.current(e),
          onDoneChord: (e) => onDoneChordRef.current(e),
          closeComposer: () => closeComposer(),
          openComposer: (x, y, anchor) => openComposerAt(x, y, anchor),
          markPoint: (cx, cy, win, nearPath) => {
            markPointRef.current(cx, cy, win, nearPath);
          },
          mark: (anchor) => {
            markRef.current(anchor);
          },
          queueRender: () => queue.current?.queue(),
        }),
      onArrive: () => machineRef.current?.bootFromParam(),
      onLeave: () => machineRef.current?.targetGone(),
      onCapableChange: (c) => {
        setCapable(c);
        liveOpts.current.onCapableChange?.(c);
      },
      // The overlay's host is our node in the PARENT's document, and XO IS the
      // hosted layout — so `removeInjectedLayer` (the one teardown that runs
      // for it) has to be able to take this one too. Nothing else can: the XO
      // branch of `sync` leaves the target's document and `layerDoc` both null.
      removeXOLayer: () => xo.remove(),
      // SEVERAL CHATS, ONE FRAME (foreign posture): adoption and release
      // hand over between instances instead of lasting a mount's life.
      ...(shareToken
        ? {
            shared: true,
            layerOwner: shareToken,
            // Released (this chat was hidden): what this instance still has on
            // the page that the target's own release cannot reach — the card
            // portaled into the layer, the root's margin, the picker standing
            // in the bar, the owner-document keys. Owner-checked or our own
            // nodes only, so the chat now shown keeps everything of its own.
            onRelease: () => {
              closeComposer();
              bindOwnerKeys(null);
              pushBar(null);
              const pick = toolNode.current;
              if (pick && pick.ownerDocument !== ownDoc) {
                try {
                  pick.remove();
                } catch {
                  /* the bar's document went first */
                }
              }
              layerRef.current = { pins: null, hl: null, bar: null, stage: null, root: null };
            },
          }
        : {}),
      resolveLayer: (doc, isXo) => {
        if (!isXo) xo.remove();
        const bind = isXo
          ? xo.resolve()
          : liveOpts.current.hosted
            ? injectLayer(doc, barHandlers(), shareToken)
            : null;
        if (bind) {
          layerRef.current = { ...bind, stage: bind.stage };
          return;
        }
        // The split layout's boxes are React's (`AnnPins`), and its bar is the
        // row in this document — no shadow root, and nothing to portal INTO,
        // which is also what makes the portal unreachable there without a second
        // flag (T:6041).
        const sp = splitPins.current;
        layerRef.current = {
          pins: sp ? sp.pins : null,
          hl: sp ? sp.hl : null,
          bar: splitBar.current,
          stage: sp ? sp.stage : null,
          root: null,
        };
      },
      document: ownDoc ?? undefined,
    });
  }
  const target = targetRef.current;

  const toolRef = useRef<AnnTool>(tool);
  toolRef.current = tool;

  // ── the recorder's mark writers ──────────────────────────────────────────
  const markRef = useRef<(anchor: AnnAnchor) => void>(() => {});
  const markPointRef = useRef<
    (cx: number, cy: number, win: Window | null, nearPath?: string) => void
  >(() => {});
  // NO `t` ON EITHER FALLBACK, and that is the honest answer rather than a
  // missing feature. `t` means "seconds into the recording", and these two
  // writers are exactly the path taken when there is no recorder to have one:
  // `wire-target` asks `recMark`/`recMarkPoint` first and only falls through
  // when the recorder declines. They used to stamp `stampOf(atMs - recStart)`
  // against a `recStart` NOTHING ever wrote, i.e. a raw `performance.now()` —
  // an absolute 1.8e9 that `assignWords` would then sort the transcript on. The
  // stamp belongs to whoever owns the clock, and where no clock is running the
  // answer is no stamp (`setRecStart` went with it).
  const mark = useCallback(
    (anchor: AnnAnchor) => store.add({ content: "", ...anchor }),
    [store],
  );
  const markPoint = useCallback(
    (cx: number, cy: number, win: Window | null, nearPath?: string) => {
      const anchor: AnnAnchor = {
        kind: "point",
        // `pageXY`, not a second spelling of it: `ann/geometry` owns the
        // client+scroll sum and its rounding (T:8631), and three copies of one
        // formula is the shape D146 warns about — they agree on the numbers
        // today and that is exactly what makes a later divergence quiet.
        ...pageXY(cx, cy, win),
      };
      if (nearPath) anchor.nearPath = nearPath;
      return store.add({ content: "", ...anchor });
    },
    [store],
  );
  /** A mark writer that DECLINED while its recorder calls itself recording is
   *  the START WINDOW (`state === "starting"` — the mic prompt): the click
   *  belongs to a walkthrough that has no clock to stamp it against yet.
   *  Dropped rather than written as a typed note, because a wordless typed note
   *  under a bar that says "Voice annotation" is the one reading that is wrong
   *  whichever way the start ends (Bugbot, PR #1074). Only where there IS a
   *  writer: a caller with no `recMark` of its own still gets the fallback
   *  above, which is the whole reason it exists. */
  const startWindow = () => !!liveOpts.current.recorder?.()?.recording();
  markRef.current = (anchor) => {
    const write = liveOpts.current.recMark;
    if (write) {
      if (write(anchor)) return;
      if (startWindow()) return;
    }
    mark(anchor);
  };
  markPointRef.current = (cx, cy, win, nearPath) => {
    const write = liveOpts.current.recMarkPoint;
    if (write) {
      if (write(cx, cy, win, nearPath)) return;
      if (startWindow()) return;
    }
    markPoint(cx, cy, win, nearPath);
  };

  function onXOPoint(x: number, y: number): void {
    const r = liveOpts.current.recorder?.();
    if (r && r.recording()) {
      markPointRef.current(x, y, null);
      return;
    }
    // Overlay-relative from birth, and `shot: null` stays null for ever: there
    // is nothing we are allowed to rasterise over there (T:6329).
    openComposerAt(x, y, { kind: "point", x, y, shot: null });
  }

  function barHandlers() {
    return {
      onDone: () => void machineRef.current?.done(),
      onStop: () => liveOpts.current.recorder?.()?.end(),
      onDiscard: () => machineRef.current?.discard(),
      onResize: (b: HTMLElement) => {
        if (b === (layerRef.current.bar ?? splitBar.current)) barFit(b);
      },
    };
  }

  // ── Escape ───────────────────────────────────────────────────────────────
  const onEscapeRef = useRef<(e: KeyboardEvent) => void>(() => {});
  const onEscape = useCallback(
    (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const act = escapeAction(
        liveOpts.current.viewerOpen?.() ?? false,
        isOpen(popRef.current),
        machineRef.current?.armed() ?? false,
      );
      if (!act) return;
      // A PRESS WE CANNOT ANSWER IS NOT OURS TO CLAIM. The viewer is the host's
      // to close, and this handler is bound on BOTH documents: on the chat's the
      // chat's own listener has already returned early for an open viewer, and
      // in the FRAMED document there is nothing here that can close it — so
      // `preventDefault` would only eat the key and leave the viewer open.
      if (act === "close-viewer") return;
      e.preventDefault();
      if (act === "close-composer") closeComposer();
      else if (act === "exit-annotate") machineRef.current?.escape();
    },
    [closeComposer],
  );
  onEscapeRef.current = onEscape;

  // ── ⌘↩ / Ctrl+↩ ──────────────────────────────────────────────────────────
  const onDoneChordRef = useRef<(e: KeyboardEvent) => void>(() => {});
  const onDoneChord = useCallback((e: KeyboardEvent) => {
    if (!isDoneChord(e)) return;
    const m = machineRef.current;
    // ONLY A ROUND THIS KEY CAN FINISH. Unarmed, ⌘↩ is nobody's here and must
    // stay free for whatever claims it outside the mode; and while a
    // WALKTHROUGH owns the mode `done()` refuses anyway (its own door, Bugbot
    // PR #1074) — asking here as well is what keeps `preventDefault` off a
    // press we did not act on.
    if (!m || !m.armed() || walkthroughOwns(m.mode())) return;
    e.preventDefault();
    void m.done();
  }, []);
  onDoneChordRef.current = onDoneChord;

  /**
   * THE LIVE ANSWER TO "is there a round to send" (see `AnnotationsApi`). Reads
   * the STORE, so a note committed one line above a send is already in it, and
   * asks the machine for the walkthrough's window rather than a `mode` prop that
   * is one commit behind for the same reason.
   *
   * Stable: `store` is built once per mount and the machine is read through its
   * ref, so the composer's `submit` closure can hold this for ever without
   * holding a stale answer with it.
   */
  const hasSendableNow = useCallback(
    () => hasSendable(store.list(), walkthroughOwns(machineRef.current?.mode() ?? "off")),
    [store],
  );

  // ── wiring ───────────────────────────────────────────────────────────────
  useEffect(
    () =>
      store.subscribe((next) => {
        setList(next);
        // AND REPAINT. The chips are React's and update themselves from this
        // very state; the PINS are not — they are `paintPins`' imperative nodes
        // in whichever document the layer stands in, and nothing else in this
        // subsystem watches the list. So a note committed by the composer got
        // its chip and no pin until something unrelated (a resize, a scroll, a
        // mode change) happened to repaint. T ends `annSave` in a render for
        // exactly this reason; the queue is what makes a merge of N notes one
        // frame instead of N.
        queue.current?.queue();
        // AND THE SHOWN PAGE'S KEPT PICTURE is retaken (`ann/page-shots`): the
        // list is the one thing it depends on.
        pageShots.current?.touch();
        // AND A NEW CANVAS NOTE ASKS WHICH NODE IS UNDER ITS CLICK
        // (`ann/node-at`): asynchronous, patched on when the answer lands.
        nodeAt.current?.see(next);
      }),
    [store],
  );
  useEffect(() => machine.subscribe((m) => setMode(m)), [machine]);

  const hasPages = !!opts.page;
  useEffect(() => {
    // A PICTURE KEPT PER PAGE (SPEC §56 WS-56): a tab that is not shown cannot
    // be photographed, so each page's picture is taken while its notes are
    // made. Built in an effect, so a mount React runs twice disposes its own.
    if (!hasPages) return;
    const shots = createPageShots({
      // The page on screen, and only while its frame is the target: a tab
      // with nothing to mark has a page (the camera names it) and no notes.
      page: () => {
        const key = pageNow()?.key ?? null;
        return key !== null && targetRef.current?.frame() ? key : null;
      },
      pending: () => store.pending(),
      // A note a send has taken stays in the list until its run ends cleanly
      // (`resolveSent`), and comes back unsent when the send fails: its page's
      // picture is kept for that long.
      held: () => store.list(),
      epoch: () => pageSeen.current.epoch,
      letter: (n) => labelFor(store.list().findIndex((c) => c.id === n.id)),
      busy: () => sendHold.current > 0,
      take: async (notes) => {
        const t = targetRef.current;
        if (!t) return null;
        // The frame the HOST marks now, not the one the last paint saw: a tab
        // switch leaves the old frame in the document, hidden.
        t.sync();
        const frame = t.frame();
        if (!frame) return null;
        const xo = t.xo();
        // Spots and bitmap from one instant, against a pane the bar's margin
        // may be pushing down — the same rule, and the same hold, as the
        // send's own overview.
        const spots = spotsFor(notes, {
          doc: t.doc(),
          xo,
          stage: layerRef.current.stage as { clientWidth: number; clientHeight: number } | null,
          resolve: (c, d) => store.resolve(c, d),
        });
        // …and which view of the page, from that same instant (D1575) — kept
        // only if the view has not moved by the time the picture is in.
        const viewSigEnd = viewSigAcross(frame);
        shotHold.current += 1;
        try {
          let captured: Awaited<ReturnType<typeof capturePaneBitmap>>;
          let viewSig: string | null;
          try {
            captured = await capturePaneBitmap(frame, now() + PAGE_SHOT_BUDGET_MS, {
              xo,
              // No tab-share prompt behind the reader's back: a cross-origin
              // page the native still cannot take keeps no picture.
              strategies: { tab: async () => null },
            });
          } finally {
            viewSig = viewSigEnd();
          }
          const { pane, via } = captured;
          if (!pane) return null;
          return { pane, via, caveats: caveatsOf(pane, rectOf), spots, viewSig };
        } finally {
          shotHold.current = Math.max(0, shotHold.current - 1);
          if (shotHold.current === 0) barPush.current?.(barWant.current);
        }
      },
    });
    pageShots.current = shots;
    // Notes the URL handed back at boot are already in the list.
    shots.touch();
    return () => {
      shots.dispose();
      if (pageShots.current === shots) pageShots.current = null;
    };
  }, [hasPages, store, pageNow, now]);

  useEffect(() => {
    // The boot arm and the target loop, in T's order: the boot default reads
    // `annmode` (OFF unless it says exactly "1"), then the poll starts asking.
    machine.bootFromParam();
    const stop = target.start();
    return () => {
      stop();
      // A frame queued by a scroll or a mutation would otherwise fire after the
      // unmount and paint into detached nodes.
      queue.current?.dispose();
    };
  }, [machine, target]);

  useEffect(() => {
    // THIS document's half of the outside-click dismissal (T:7395). The other
    // half hangs off the target's document, because a click inside a frame never
    // bubbles out of it — each document dismisses what the other cannot see.
    const doc = ownDoc;
    if (!doc) return;
    const onDown = (e: Event) => {
      const pop = popRef.current;
      if (pop && dismissesComposer(pop, e.target)) closeComposer();
    };
    doc.addEventListener("mousedown", onDown);
    return () => doc.removeEventListener("mousedown", onDown);
  }, [ownDoc, closeComposer]);

  useEffect(() => {
    // A theme flip repaints the bar: the tokens are COPIED onto a bar standing
    // in another document, not live (T:6797).
    const doc = ownDoc;
    const view = doc && doc.defaultView;
    if (!doc || !view || !view.MutationObserver) return;
    const mo = new view.MutationObserver(() => renderRef.current());
    mo.observe(doc.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => mo.disconnect();
  }, [ownDoc]);

  useEffect(() => {
    // T:8849 — a window resize re-measures every pin.
    const view = ownDoc && ownDoc.defaultView;
    if (!view) return;
    const onResize = () => renderRef.current();
    view.addEventListener("resize", onResize);
    return () => view.removeEventListener("resize", onResize);
  }, [ownDoc]);

  useEffect(() => {
    // T:8748 — a reload or close mid-walkthrough ASKS first (Akshil, 2026-09-07,
    // option 1): the recording cannot survive the page, so the one thing this
    // document can do for it is make leaving deliberate. EVERY layout (Bugbot,
    // PR #1046) — the full-page and split chats record too.
    const view = ownDoc && ownDoc.defaultView;
    if (!view) return;
    const onBeforeUnload = (e: Event) => {
      if (!liveOpts.current.recorder?.()?.recording()) return;
      e.preventDefault();
      (e as BeforeUnloadEvent).returnValue = "A walkthrough is recording — leave and stop it?";
    };
    view.addEventListener("beforeunload", onBeforeUnload);
    return () => view.removeEventListener("beforeunload", onBeforeUnload);
  }, [ownDoc]);

  useEffect(() => {
    // T:8776 — the HOSTED teardown. The layer is OUR node in THEIR document, and
    // the host tears this component down without warning; nothing survives us to
    // clean it up, so the pins were left painted over the content pane for as
    // long as the user stayed in the other mode. DOM removal only.
    if (!opts.hosted) return;
    const view = ownDoc && ownDoc.defaultView;
    if (!view) return;
    const teardown = () => {
      // `annOn = false` IS T'S FIRST LINE (T:8797), and its comment says what
      // for: it "gates any handler of ours the browser does still run". Native
      // leans on `release()` taking the eight in-frame listeners off, which is
      // sufficient TODAY — but it left `machine.armed()` reading true after
      // pagehide, so any future armed-gated handler would have had no belt to
      // that brace. Cheap, and it puts the state where the DOM already is.
      // `forceOff()`, NOT `set(false)` (PR3 review, finding #1). The disarm door
      // ends a live recording with `end()`, which continues into `transcribe` →
      // `deliver` → the automatic send — and since this teardown ALSO runs on a
      // React unmount, an in-app navigation fired a transcription and a send
      // into a chat that no longer existed. `set(false)` also left the recorder
      // in `settling`, so the `abandon()` that used to follow it here was dead
      // code: the seam that was added to stop the send was unreachable from the
      // one path that needed it.
      //
      // `forceOff()` is T:8797's bare `annOn = false` plus the KEEP-ONLY STOP
      // that is T:8796-8812's own ending — the audio stops, the file is kept,
      // and nothing is transcribed or sent, because "this document is going away
      // and there is no panel to show one in". No param write, no composer
      // close, no repaint on the way down either.
      machineRef.current?.forceOff();
      bindOwnerKeys(null);
      targetRef.current?.disconnectObserver();
      targetRef.current?.removeInjectedLayer();
      // AND THE MARGIN BACK. `createBarPush` puts an `!important` 43px
      // `margin-top` on the app's root while the bar shows; the bar goes with
      // the layer above, and without this hand-back the content pane was left
      // pushed down by a bar that is not there for as long as the reader stayed
      // in that mode (measured in the browser, PR3 round 2).
      //
      // UNCONDITIONAL, unlike the paint's own hand-back: this document is going
      // away, so there is no photograph left to protect and a margin left on the
      // host's pane would outlive everything that could take it off (`pushBar`).
      barWant.current = null;
      barPush.current?.(null);
      const pop = popRef.current;
      if (pop && ownDoc) unportalPop(pop, ownDoc, liveOpts.current.composerHome ?? (() => ownDoc.body));
      targetRef.current?.releaseGuards();
    };
    view.addEventListener("pagehide", teardown);
    return () => {
      view.removeEventListener("pagehide", teardown);
      // A React unmount is the same event as far as the host's document is
      // concerned: the guards are on objects that outlive us, and to the next
      // instance they would read as "already adopted".
      teardown();
    };
  }, [opts.hosted, ownDoc, bindOwnerKeys]);

  // THE PAGE ON SCREEN, for the chips, even where no paint runs: switching
  // between two tabs that have nothing to mark moves no target, so nothing
  // repaints — but a chip's "on <page>" caption still has to follow. Only for a
  // chat that has pages; every other mount keeps no timer.
  const paged = !!opts.page;
  useEffect(() => {
    if (!paged) return;
    const look = () => setPageKey(pageNow()?.key ?? null);
    look();
    const id = setInterval(look, ANN_TARGET_POLL_MS);
    return () => clearInterval(id);
  }, [paged, pageNow]);

  // ── the API ──────────────────────────────────────────────────────────────
  const chips = useMemo(
    () => (paged ? chipsOf(list, { current: pageKey }) : chipsOf(list)),
    [list, paged, pageKey],
  );

  const editNote = useCallback(
    (note: Annotation) => {
      const t = targetRef.current;
      // A NOTE OF ANOTHER PAGE resolves against nothing here: its anchors name
      // a document that is not on screen. Its editor opens where a chip with
      // no spot opens one, so its words stay editable (SPEC §56 WS-55).
      const pg = pageState();
      const here = noteOnPage(note, pg.current, pg.paged);
      // The frame the host marks NOW (the send's rule): the target's last
      // sync can be a poll behind a tab switch.
      if (here && pageOpt.current) t?.sync();
      const doc = here ? (t?.doc() ?? null) : null;
      const spot = t && here ? pinSpotOf(note, doc, t.xo(), (c, d) => store.resolve(c, d)) : null;
      const el = !spot && doc ? store.resolve(note, doc) : null;
      const at = chipEditXY(
        spot,
        el ? rectOf(el) : null,
        layerRef.current.stage as { clientWidth: number; clientHeight: number } | null,
        liveOpts.current.hosted,
      );
      openEditorAt(note, at.x, at.y);
    },
    [store, openEditorAt, pageState],
  );

  const removeNote = useCallback(
    (note: Annotation) => {
      if (editing.current === note.id) closeComposer();
      store.remove(note.id);
    },
    [store, closeComposer],
  );

  return {
    annotations: list,
    mode,
    armed,
    tool,
    locked,
    capable,
    layout: target.layout(),
    chips,

    onCommentSeat() {
      // WHILE A WALKTHROUGH OWNS THE MODE THE SEAT DOES NOTHING (2026-09-06):
      // the stop is the bar's ■, not a neighbouring seat. Through the START
      // window and the settle as well as the recording itself — the same set
      // `seatsAria` draws inert, so what the seat SAYS and what it DOES cannot
      // disagree, and a click reaching this from a stale render mid-settle
      // cannot send the marks the transcript is still on its way to fill
      // (Bugbot, PR #1074).
      const m = machine.mode();
      if (m !== "off" && m !== "comment") return;
      if (machine.armed()) void machine.done();
      else machine.set(true);
    },
    arm: () => machine.set(true),
    done: () => machine.done(),
    discard: () => machine.discard(),
    setTool: setToolNow,
    editNote,
    removeNote,

    onEscape,
    onDoneChord,
    hasSendable: hasSendableNow,
    arriveNarrowChat: () => machine.arriveNarrowChat(),
    remeasure: () => renderRef.current(),
    onFrameLoad: () => {
      // The frame's own `load` is what `target.watch` already listens for; this
      // seam exists for the host that owns the element and would rather tell us
      // than have us bind a second listener to it.
      target.sync();
      renderRef.current();
    },
    bindStage: (stage) => {
      // The pane's view box, for the layouts whose stage is a node of THIS
      // document. Nothing to hold: `AnnPins` binds the boxes inside it, and the
      // stage comes back with them — this seam only says "the pane moved".
      if (stage) renderRef.current();
    },
    bindPins: (bind) => {
      splitPins.current = bind;
      renderRef.current();
    },
    bindBar: (bar) => {
      splitBar.current = bar;
      renderRef.current();
    },
    bindPop: (pop) => {
      popRef.current = pop;
    },
    popHandlers: popHandlers.current,

    clearAnnotations: () => store.clear(),
    render: () => renderRef.current(),
    setMode: (on) => machine.set(on),
    rescueComposer: () => closeComposer(),
    stow: () => {
      const kept = store.pending();
      closeComposer();
      machine.forceOff();
      store.clear();
      renderRef.current();
      return kept;
    },
    reload: () => store.reload(),
    seePage: () => {
      if (paged) setPageKey(pageNow()?.key ?? null);
    },

    async overviewForSend(captureOpts) {
      // A MARK WHOSE WORDS ARE STILL COMING IS NOT ON THIS MESSAGE
      // (`isSendableNow`, Bugbot PR #1074): through the recording and both
      // tenses of the settle a wordless stamped mark belongs to the walkthrough,
      // and an Enter typed meanwhile used to fold it in — the transcript then
      // wrote its words onto a note already stamped `sent`. The composer stays
      // live either way: the words the reader typed are sent, the marks wait for
      // theirs, and the walkthrough's own auto-send takes them the moment
      // `assignWords` has filled them in.
      const live = walkthroughOwns(machine.mode());
      const pending = store.pending().filter((n) => isSendableNow(n, live));
      if (!pending.length) return { notes: [], overview: null };
      // The letters FIRST, because the badge and the wire's `label` are the same
      // string and the picture is drawn from it (T:16053).
      const stamped = store.stampLabels(pending);
      // A CANVAS NOTE'S NODE MAY STILL BE ON ITS WAY (`ann/node-at`): waited
      // for below, behind the live capture and bounded, so a quick send does
      // not lose the name. Started now, awaited nowhere before the capture.
      const nodeAtWait = nodeAt.current?.settled(stamped.map((n) => n.id)) ?? null;
      // THE TARGET FOLLOWS THE HOST'S MARK NOW (review, PR #2616): the page
      // below is the host's live answer, and the frame was the target's last
      // sync — up to a poll behind a tab switch, which would photograph the
      // previous page under this one's name. The note card's take syncs for
      // the same reason.
      if (pageOpt.current) targetRef.current?.sync();
      // PER PAGE (SPEC §56 WS-55): only the page on screen can be photographed,
      // so only its notes are badged; every other page's notes go with the
      // sentence that says why no picture shows them. One split, so a later
      // stage can hand `elsewhere` a picture stored per page instead.
      const pg = pageState();
      const { here, elsewhere } = splitByPage(stamped, pg.current, pg.paged);
      const page = pg.paged ? pageNow() : undefined;
      const shown = pg.paged ? { page: page ?? null } : {};
      /** The send's own fields (the letter, the picture's word on each note,
       *  the legacy crop fields cleared) onto the notes AS THEY ARE NOW, by
       *  id: a note edited during the captures keeps its edit, and one removed
       *  meanwhile is not brought back (review, PR #2616). */
      const settleNotes = (marks: Record<string, AnnMark> | null): Annotation[] => {
        const live = new Map(store.list().map((n) => [n.id, n]));
        const current = stamped.flatMap((n) => {
          const c = live.get(n.id);
          return c ? [{ ...c, label: n.label }] : [];
        });
        const notes = applyOverview(current, marks);
        store.merge(notes);
        return notes;
      };
      // A PAGE THAT IS NOT ON SCREEN is shown by the picture kept of it while
      // its notes were made (WS-56), lettered now; a page with none kept says
      // why no picture shows it. The page on screen is counted first, then the
      // pages whose notes are newest, up to `ANN_PAGE_PICTURES_MAX`.
      sendHold.current += 1;
      try {
        // THE PAGE ON SCREEN IS PHOTOGRAPHED FIRST, before anything is awaited
        // (review, PR #2616). Its frame, document and layout are read in the
        // same tick as the page key above, so a tab switch during the other
        // pages' encodes cannot put another page's pixels under this page's
        // name — and the bar's margin is held (`shotHold`) from here, so a ✓
        // Done that disarms meanwhile cannot move the pane before its picture.
        let overview: OverviewResult | null = null;
        /** The page moved between the page read and the frame read: no live
         *  picture of the notes' page, which they say. */
        let moved = false;
        let liveSig: string | null = null;
        let liveSigEnd: () => string | null = () => null;
        if (here.length) {
          const t = targetRef.current;
          const frame = t?.frame() ?? null;
          const doc = t?.doc() ?? null;
          const xo = t?.xo() ?? false;
          const stage = layerRef.current.stage as { clientWidth: number; clientHeight: number } | null;
          moved = pg.paged && (pageNow()?.key ?? null) !== pg.current;
          // Which view, in this same tick (D1575): a page's camera screenshot
          // of the same view is left off this send.
          if (pg.paged && !moved) liveSigEnd = viewSigAcross(frame);
          // AND THE BAR'S MARGIN STAYS UP UNTIL THE PICTURE IS TAKEN
          // (`pushBar`): the badge points below are measured NOW, against a
          // pane the bar has pushed down, and a disarm racing the capture (✓
          // Done sends and disarms without waiting) would photograph a pane
          // that has since moved up by the bar's own height.
          if (!moved) {
            shotHold.current += 1;
            // …and the page must still be the same one when the picture comes
            // back: a tab switched DURING the capture (the native still is
            // taken a moment after its rect is read, the DOM road walks over
            // time) can hold another tab's pixels. Counted, not compared: a
            // switch there and back is still a switch (`pageSeen.epoch`).
            const epoch = pageSeen.current.epoch;
            try {
              try {
                overview = await overviewFor(
                  frame,
                  here,
                  { doc, xo, stage, resolve: (c, d) => store.resolve(c, d) },
                  captureOpts,
                );
              } finally {
                // The view the picture shows, or unknown if it moved meanwhile.
                liveSig = liveSigEnd();
              }
              if (pg.paged && ((pageNow()?.key ?? null) !== pg.current || pageSeen.current.epoch !== epoch)) {
                // No picture is better than a wrong one: the notes go with
                // their words and say their page was not the one on screen.
                for (const url of [overview?.capture.thumb, ...(overview?.capture.crops ?? []).map((c) => c.thumb)]) {
                  if (!url) continue;
                  try {
                    URL.revokeObjectURL(url);
                  } catch {
                    /* already gone */
                  }
                }
                overview = null;
                moved = true;
              }
            } finally {
              shotHold.current = Math.max(0, shotHold.current - 1);
              // The paint's last word, replayed now that the photograph is safe.
              // Only the LAST capture out hands the margin back — two sends in
              // flight are a window the send latch closes, but the counter is
              // what makes that a fact of this file rather than a promise made
              // in another.
              if (shotHold.current === 0) barPush.current?.(barWant.current);
            }
          }
        }
        if (nodeAtWait) await nodeAtWait;
        const { marks: otherMarks, others } = await pictureOtherPages(elsewhere, pageShots.current, overview);
        const extra = others.length ? { others } : {};
        if (moved) {
          for (const n of here) otherMarks[n.id] = ANN_OFFSCREEN_OTHER_PAGE;
          return { notes: settleNotes(otherMarks), overview: null, ...shown, ...extra };
        }
        if (!here.length) {
          return { notes: settleNotes(otherMarks), overview: null, ...shown, ...extra };
        }
        const notes = settleNotes(
          overview ? { ...otherMarks, ...overview.marks } : elsewhere.size ? otherMarks : null,
        );
        return { notes, overview, ...shown, ...extra, ...(overview && liveSig ? { viewSig: liveSig } : {}) };
      } finally {
        sendHold.current = Math.max(0, sendHold.current - 1);
      }
    },
    markSent: (notes) => store.markSent(notes),
    unmarkSent: (notes) => store.unmarkSent(notes),
    resolveSent: () => store.resolveSent(),

    store,
    machine,
    target,
    mark,
    markPoint,
    setClock: (text) => {
      clock.current = text;
      const bar = layerRef.current.bar ?? splitBar.current;
      if (bar) paintBar(bar, {
        mode: machine.mode(),
        clock: text,
        picker: target.xo() ? null : toolNode.current,
        onPickerClick: onPickerClick.current,
        ownDoc: ownDoc ?? bar.ownerDocument,
        ...destPaint(),
      });
    },
  };
}

/** T:6801's clock text — `m:ss · N`, one writer for the strip's label and the
 *  bar's `.clk` so the two faces of one fact cannot disagree. */
export function recClockText(elapsedMs: number, marks: number): string {
  return clockOf(elapsedMs / 1000) + (marks ? " · " + marks : "");
}

/** T:6816 `annSeatsAria` — the strip's inert seats, spoken: `aria-disabled`
 *  follows the same two state classes the stylesheet dims by (Akshil,
 *  2026-09-06). Exported for the integrator, since the seats are `ui/AnnStrip`'s
 *  and this hook does not own them. */
export function seatsAria(
  mode: AnnMode,
  /** `annOn`. Defaults to `mode !== "off"`, which is right for every state but
   *  the Esc'd settle — see the `comment` seat's reasoning below. */
  annOn: boolean = mode !== "off",
): {
  comment: boolean;
  annotate: boolean;
  screenshot: boolean;
} {
  const recording = mode === "recording";
  const armed = annOn;
  // THE WALKTHROUGH OWNS THE SEAT UNTIL ITS WORDS LAND (Bugbot, PR #1074) —
  // BUT ONLY WHILE THE READER IS STILL IN THE MODE.
  //
  // `recording` alone was the first test, and it was too loose: through
  // Stopping…/Transcribing… the seat came back to life wearing the `.on` ✓ Done
  // face, and a click there ran `done()` — auto-submitting the walkthrough's
  // wordless stamped marks and disarming mid-transcription, so the transcript
  // landed on notes already sent empty. `walkthroughOwns(mode)` alone is too
  // tight: it also covers the settle the reader has ALREADY LEFT with Esc,
  // where T:7656-7660 is explicit that the seat comes back — "Esc during a
  // transcription disarms HERE, and a seat left disabled until annRecEnd's
  // finally would block exactly the re-arm the epoch guard is written to
  // protect."
  //
  // Both facts hold at once when the test is "the settle still OWNS the mode",
  // which is the walkthrough's phase AND `annOn`. Armed + settling → inert, and
  // the ✓ Done click that broke things is unreachable. Disarmed + settling →
  // live, and the click ARMS A NEW ROUND rather than finishing the old one,
  // which is precisely what the epoch guard in `end()` exists to keep safe.
  const owned = walkthroughOwns(mode) && armed;
  return { comment: owned, annotate: armed && !recording, screenshot: armed };
}
