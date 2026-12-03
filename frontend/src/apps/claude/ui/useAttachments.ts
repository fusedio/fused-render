// THE TRAY: the attachments this message is about to carry, and the four ways
// they get in (camera, paste, drop, real-path drag).
//
// T keeps them in one module-level array (`shotAttached`, T:5995) and calls
// `renderAnn()` after every mutation; here it is state, and the rules that array
// carried come with it:
//
//   * ONE PANE SEAT — a second camera click REPLACES the first picture (D285,
//     T:11309). "The pane, now" has exactly one answer, and two photographs of
//     the same screen in one message is a receipt nobody reads. Pasted pictures
//     are the other kind and stack freely.
//   * NO COUNT CAP (D617) and no size refusal (D615).
//   * CHIPS LAND IN ORDER (T:11625): the upload is sequential, so a drop of six
//     arrives as six chips in the order the user brought them.
//   * A FAILED SEND HANDS THEM BACK, PREPENDED (T:16093, 16708): the user
//     attached them deliberately and may not be able to retake them, and a
//     picture attached WHILE the send was in flight keeps its place after the
//     ones that were already waiting.
import { useCallback, useEffect, useRef, useState } from "react";

import { paneShotBlock } from "../protocol/wire";
import { frameIsCrossOrigin } from "../shots";
import type { Attachment, Receipt } from "../shots/types";
import { shotsShownByOverview, viewSigAcross } from "../shots/view-sig";
import { ATTACH_API, type AttachApi } from "./attachApi";

export interface UseAttachmentsOptions {
  /** The real pipeline by default; replaced whole in tests (`ATTACH_API`). */
  api?: AttachApi;
  /** The pane's iframe, read at gesture time. */
  frame(): HTMLIFrameElement | null;
  /** What the shutter flashes over — the frame's own box (T:11233 uses the
   *  highlight layer's parent, which is that same box). */
  flashHost(): HTMLElement | null;
  /** "preview" / "app": the word the wire block uses for the pane. */
  paneNoun: string;
  /** The pane's picture comes from HERE instead of a capture of `frame()`:
   *  the canvas page's shot of its cross-origin workbench (`shots/canvas-shot`).
   *  Read at gesture time. */
  paneShot?: (what?: string) => Promise<{ blob: Blob | null; why?: string; note?: string; fix?: string }>;
  /** THE PAGE THE CAMERA PHOTOGRAPHS, for a chat whose pictures are of pages
   *  beside it and not of its own pane (SPEC §56 WS-55): read at gesture time.
   *  Its presence makes the pane seat ONE PER PAGE — a retake replaces that
   *  page's picture and leaves another page's alone — and puts the page's
   *  name on the picture. */
  page?: () => { key: string; label: string; name: string } | null;
  /** The shots dir, when a caller knows it. Left out, the pipeline's own
   *  resolved answer is used — either way it is FILTERED OUT of
   *  the Read rules, because the spawn line pre-approves it unconditionally and
   *  a duplicate rule would grow on every turn (T:11698).  */
  shotsDir?: string;
}

/** What a send takes out of the tray. */
export interface OutgoingAttachments {
  /** The `<pane-shot>` block, or nothing at all when the tray was empty. */
  blocks: string[];
  /** One Read rule each, for the directories real-path attachments live in. */
  readDirs: string[];
  /** The rows the sent turn wears. */
  receipts: Receipt[];
  /** The attachments themselves, so a send that never landed can hand them
   *  back. */
  items: Attachment[];
}

export interface Attachments {
  items: Attachment[];
  /** A capture is in flight: the camera goes inert (T:11203 `shotBusy`). */
  capturing: boolean;
  /** Why the LAST capture changed nothing, while the seat kept the picture it
   *  already held (`capture`, the "refusal never evicts" branch) — or null.
   *  Cleared on its own after `REFUSAL_SHOWN_MS`, and at the next capture. */
  refusal: string | null;
  /** The picture is taken and on its way to the shots dir (a host shot's
   *  second half): the seat reads "Saving…" so the phase the scrim no longer
   *  covers is still seen to be under way. */
  saving: boolean;
  /** The camera (T:11258 `shotAttachPane`). */
  /** `what` goes to a host-supplied `paneShot` (the canvas page's targets). */
  capture(what?: string): Promise<void>;
  /** ⌘V and a drop of bytes (T:11557 `shotAttachFiles`). */
  addFiles(files: readonly File[]): Promise<void>;
  /**
   * A drag from inside fused-render: the real path, no upload (T:11680).
   *
   * Resolves to a REVERT — this call's own undo, and NOTHING else's. A caller
   * that later decides this particular restore turned out to be stale (a
   * newer restore already in flight, or already landed, for the same
   * composer) calls it to take back exactly what THIS call put in the tray:
   * no epoch bump, and no reach for `discard()`, either of which would also
   * abort or wipe whatever that newer restore added (Bugbot #4028927464). A
   * no-op past its first call, so a caller free with it costs nothing.
   */
  addPaths(paths: readonly string[]): Promise<() => void>;
  /** The chip's ✕ and the viewer's Discard (T:10654 `shotDrop`). */
  remove(att: Attachment): void;
  /**
   * Empty the tray INTO a send.
   *
   * `lead` rides the same `<pane-shot>` block and the same receipt row the
   * tray's own pictures do, FIRST in the list, and is not part of `items`:
   * PR3's badged overview is the page's own picture of a pane that has since
   * moved on, so a send that never launched must NOT hand it back as a chip the
   * way it hands back what the user attached (T:16549-16553, 16698-16708).
   */
  take(lead?: readonly Attachment[]): OutgoingAttachments;
  /** The send never landed: put them back, prepended. */
  giveBack(items: readonly Attachment[]): void;
  /**
   * THE WORDS WENT OUT WITHOUT US. Somebody else sent this conversation's draft
   * (the Board's drag of a Done row into In Progress — platform/lib/drafts
   * `onChatDraftSpent`), files included, straight off the server's copy. The
   * tray is now holding handles to a message that has already been sent, so it
   * empties itself the way an unmount does: every ready chip revoked, and a
   * chip whose bytes are still on their way revoked the moment they land
   * instead of becoming a chip — and the same for a capture or a path
   * registration still past its `await` — otherwise that late arrival
   * autosaves an attachments-only draft under the key and un-spends it
   * (Bugbot, PR #1140).
   * Not `take()`: that is the send primitive, keeps its pictures alive for a
   * `giveBack`, and leaves pending chips in place by design.
   */
  discard(): void;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The pane seat's placeholder while a HOST shot is out (`paneShot`): one id,
 *  so the answer can tell it from a picture the seat already held. */
const PENDING_PANE_ID = "pending:pane";

/** How long a refused retake's sentence stays under the chips. */
export const REFUSAL_SHOWN_MS = 8000;

export function useAttachments(opts: UseAttachmentsOptions): Attachments {
  const { api = ATTACH_API, frame, flashHost, paneNoun, shotsDir, paneShot } = opts;
  const pageRef = useRef(opts.page);
  pageRef.current = opts.page;
  const paged = !!opts.page;
  const paneShotRef = useRef(paneShot);
  paneShotRef.current = paneShot;
  const [items, setItems] = useState<Attachment[]>([]);
  const [capturing, setCapturing] = useState(false);
  const [saving, setSaving] = useState(false);
  /**
   * THE TRAY, AS OF NOW. Read by `take()`, which must see what the tray holds at
   * THAT moment rather than what the render it was created in closed over — and
   * read by the unmount cleanup below, which is the only thing left that can
   * release these Blobs.
   *
   * It is written by `commit` and NOT in the render body, because a render is
   * too late for the one case the unmount revoke exists for: a picture added by
   * `capture`/`addFiles`/`addPaths` whose `setItems` had not painted yet when the
   * parent went away was never in `live.current`, so its Blob was pinned for the
   * life of the page — exactly the leak the cleanup is for. So the ref is the
   * source of truth for the tray's contents and `setItems` is what paints it.
   */
  const live = useRef<Attachment[]>(items);
  /** Every mutation of the tray, in one place, so the ref and the state can
   *  never disagree — computed eagerly off the ref rather than inside React's
   *  updater, whose timing is the whole bug. */
  const commit = useCallback((fn: (prev: readonly Attachment[]) => Attachment[]): void => {
    const next = fn(live.current);
    live.current = next;
    setItems(next);
  }, []);
  const seq = useRef(0);
  /**
   * T:11203 `shotBusy`, and a ref because that is the whole point: a boolean in
   * STATE is only read as of the render that closed over it, so two activations
   * in one tick — a double click, a click racing the keyboard — both passed the
   * guard and two captures ran, the second's seat-swap revoking a thumbnail a
   * chip was already showing. Latched synchronously here; `capturing` stays as
   * the thing the BUTTON reads.
   */
  const busy = useRef(false);
  /** Mounted. Every write below lands after an await (`api` is the network), and
   *  a write into a chat the user has closed is at best a React warning and at
   *  worst a tray that comes back. */
  const alive = useRef(true);
  // `api` through a ref so the unmount cleanup can run ONCE, on the real
  // unmount, rather than on every identity change of an injected pipeline.
  const apiRef = useRef(api);
  apiRef.current = api;

  useEffect(() => {
    // Set on the way IN as well: React re-runs an effect's setup after its
    // cleanup, and StrictMode does it on the first mount, so a flag only ever
    // cleared would leave the tray inert for the rest of the page's life.
    alive.current = true;
    return () => {
      alive.current = false;
      // NOTHING ELSE HOLDS THESE. A chat closed with three pending pictures in
      // the tray pinned three full-pane Blobs for the life of the page: the
      // chips that were the only handles to them went with the unmount, and the
      // send that would have revoked them never happened.
      for (const att of live.current) apiRef.current.revoke(att);
    };
  }, []);

  // WHICH TRAY an in-flight arrival belongs to. `discard()` (below) empties the
  // tray for a message that has already been sent; anything that was still
  // past an `await` at that moment — a capture, a path registration, a file
  // upload — would otherwise seat into the emptied tray a beat later and
  // autosave the just-sent files back as a draft. So every async path notes
  // the epoch it started in and, on landing, revokes instead of seating when
  // the epoch has moved (Bugbot, PR #1140, twice).
  const epoch = useRef(0);

  // A REFUSED RETAKE SAYS WHY. The seat keeps the picture it holds when a
  // second capture fails (below, Bugbot #1064) — right, and until now silent:
  // the user pressed Screenshot, the seat pulsed, and the tray came back
  // exactly as it was. A refusal the user cannot see is a dead button. The
  // sentence lives here, not on the chip's `viewNote` (that caveat rides the
  // wire under the receipt and must stay the GOOD picture's), and goes on its
  // own after a few seconds or when the next capture starts.
  const [refusal, setRefusal] = useState<string | null>(null);
  const refusalTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showRefusal = useCallback((why: string | null) => {
    if (refusalTimer.current) clearTimeout(refusalTimer.current);
    refusalTimer.current = null;
    setRefusal(why);
    if (why) {
      refusalTimer.current = setTimeout(() => {
        refusalTimer.current = null;
        if (alive.current) setRefusal(null);
      }, REFUSAL_SHOWN_MS);
    }
  }, []);
  useEffect(
    () => () => {
      if (refusalTimer.current) clearTimeout(refusalTimer.current);
    },
    [],
  );

  const capture = useCallback(async (what?: string) => {
    if (busy.current) return;
    busy.current = true;
    setCapturing(true);
    showRefusal(null);
    // BEFORE the capture, not after: the whole point is that the click is
    // answered immediately, and the capture can take a second on a large page.
    // It is also honest about the moment — the flash marks when the shutter
    // opened (T:11267).
    api.flash(flashHost());
    try {
      // READ AT GESTURE TIME, and handed DOWN: `xo` is the only thing that
      // admits the tab share, and the camera is the only caller that knows which
      // frame is being photographed. Asked for with no options at all, a
      // cross-origin pane the native path could not shoot went to a DOM clone of
      // a document this page cannot open (Bugbot, PR #1064).
      const target = frame();
      // …and WHICH PAGE that frame is, at the same moment: a tab switched
      // while the picture is saved must not rename it.
      const pg = pageRef.current?.() ?? null;
      const began = epoch.current;
      const hostShot = paneShotRef.current;
      // A HOST SHOT TAKES SECONDS (a workbench graph through html-to-image,
      // relayed through two windows), and nothing flashes for it — the pane
      // being photographed is not on this page. So the tray says so at once:
      // an empty seat gets a pending chip ("attaching…"), a held picture is
      // marked pending in place (its door shuts, its thumb stays). The answer
      // below swaps the placeholder out, or clears the mark.
      if (hostShot) {
        commit((prev) => {
          const seat = prev.findIndex((s) => s.kind === "pane");
          if (seat === -1) {
            return [...prev, { id: PENDING_PANE_ID, kind: "pane", seat: "pane", view: null, pending: true }];
          }
          const next = prev.slice();
          next[seat] = { ...prev[seat]!, pending: true };
          return next;
        });
      }
      // …and WHICH VIEW of it, in the same tick the capture starts
      // (`shots/view-sig`): only for a picture of a page, and never for a
      // host shot (the canvas's workbench is another origin). Kept only if
      // the view has not moved by the time the picture is in.
      const viewSigEnd = pg && !hostShot ? viewSigAcross(target) : () => null;
      let viewSig: string | null = null;
      let shot: Attachment;
      if (hostShot) {
        // A rejection here would strand the placeholder above as a chip that
        // never settles; a host that threw is a refusal like any other.
        try {
          const taken = await hostShot(what);
          if (alive.current) setSaving(true);
          shot = await api.attachPaneFromBlob(taken);
        } catch (err) {
          shot = await api.attachPaneFromBlob({
            blob: null,
            why: err instanceof Error ? err.message : String(err),
          });
        }
      } else {
        try {
          shot = await api.attachPane(target, {
            xo: frameIsCrossOrigin(target),
          });
        } finally {
          viewSig = viewSigEnd();
        }
      }
      if (pg) {
        shot.page = pg.key;
        shot.pageLabel = pg.label;
        shot.name = pg.name;
        if (viewSig) shot.viewSig = viewSig;
      }
      if (!alive.current || epoch.current !== began) {
        // No chip will ever show it — the tray is gone, or was emptied for a
        // message already sent — so this is the last handle to its Blob.
        api.revoke(shot);
        return;
      }
      // THE TAB SWITCHED WHILE THE PICTURE WAS TAKEN (review, PR #2616): its
      // pixels may be the new page's, and it would be named for the old one.
      // Never attached; the reader is told, and the next press retakes it.
      if (pg && pageRef.current?.()?.key !== pg.key) {
        api.revoke(shot);
        if (hostShot) {
          commit((prev) =>
            prev
              .filter((s) => s.id !== PENDING_PANE_ID)
              .map((s) => (s.kind === "pane" && s.pending ? { ...s, pending: false } : s)),
          );
        }
        showRefusal("Couldn't take the screenshot — the page changed while it was taken.");
        return;
      }
      commit((prev) => {
        // ONE SEAT PER PAGE where the pictures are of pages (WS-55): a second
        // click on the same page retakes it, a click on another page adds one.
        const seat = prev.findIndex((s) => s.kind === "pane" && (!pg || s.page === pg.key));
        if (seat === -1) return [...prev, shot];
        const held = prev[seat]!;
        // The placeholder above is "nothing held": whatever came back — a
        // picture or a refusal — is the seat's news, so it takes the seat.
        if (held.id === PENDING_PANE_ID) {
          const next = prev.slice();
          next[seat] = shot;
          return next;
        }
        // A REFUSAL NEVER EVICTS A PICTURE (Bugbot, PR #1064). The pane seat is
        // unique, so a second click REPLACES what is in it — and a capture that
        // timed out or failed to encode still comes back as an attachment, with
        // `view: null` and the reason in `viewNote` (`uploadCapture`). Swapping
        // that in threw away a screenshot the reader already had and could still
        // send: one flaky retry, and the evidence was gone with no way back.
        //
        // THE HELD PICTURE IS RETURNED UNTOUCHED, its own `viewNote` included.
        // The refusal's sentence is NOT copied onto it (Bugbot, PR #1064, second
        // pass): `viewNote` says what THIS picture does not show, and it rides
        // the wire (`toWire`) as the caveat under the receipt — so borrowing it
        // for the retry told the agent not to trust a screenshot that is
        // perfectly good, and overwrote whatever the original capture had
        // genuinely caveated. A refusal becoming a chip (T:11305) is the rule
        // for a seat with NOTHING in it, where the chip is the only news there
        // is; here the tray still shows exactly what the send will carry, which
        // is the thing that had to stay true.
        if (!shot.view && held.view) {
          api.revoke(shot); // nothing of its own to hold, but symmetrical
          // …and the pending mark a host shot put on it comes off: the seat
          // is the held picture again, door open.
          const next = prev.slice();
          if (held.pending) next[seat] = { ...held, pending: false };
          // …and the refusal is SAID, beside the chips rather than on one.
          // `why` is the capture's own sentence (`attachPaneFromBlob` /
          // `attachPane`); without one, the fact alone.
          const why = shot.why || shot.viewNote || "";
          showRefusal(
            why
              ? "Couldn't retake the screenshot: " + why
              : "Couldn't retake the screenshot — the one attached is kept.",
          );
          console.warn("screenshot retake refused: " + (why || "no reason given"));
          return next;
        }
        // The replaced picture's blob URL is the only handle to it.
        api.revoke(held);
        const next = prev.slice();
        next[seat] = shot;
        return next;
      });
    } finally {
      busy.current = false;
      if (alive.current) {
        setCapturing(false);
        setSaving(false);
      }
    }
  }, [api, flashHost, frame, commit, showRefusal]);

  /**
   * A PLACEHOLDER PER FILE, replaced as its bytes land. The pipeline yields
   * sequentially and in order, so the n-th attachment belongs to the n-th
   * placeholder — which is what keeps a drop of six from re-ordering itself
   * while the uploads race, and gives the chip a state to show meanwhile (T's
   * chips simply appear one at a time; a chip that says it is on its way is the
   * same news, earlier).
   */
  const addFiles = useCallback(
    async (files: readonly File[]) => {
      if (!files.length) return;
      if (!alive.current) return;
      const began = epoch.current;
      const ids = files.map(() => "pending:" + ++seq.current);
      commit((prev) => [
        ...prev,
        ...ids.map(
          (id): Attachment => ({ id, kind: "file", view: null, pending: true }),
        ),
      ]);
      let i = 0;
      /** Why the iteration stopped, when it stopped badly: the sentence the
       *  chips left standing get to say. */
      let broke: unknown = null;
      try {
        for await (const att of api.attachFiles([...files])) {
          const id = ids[i++];
          if (!id) break;
          if (!alive.current) {
            // Same reasoning as the camera's: the chip that would have held this
            // one's thumbnail is gone, so this is the last handle to it.
            api.revoke(att);
            break;
          }
          if (epoch.current !== began) {
            // `discard()` ran while these bytes were on their way: the message
            // they were for has been sent, so they are revoked, not seated.
            api.revoke(att);
            continue;
          }
          commit((prev) => prev.map((s) => (s.id === id ? att : s)));
        }
      } catch (err) {
        // `attachFile` is written never to throw, and a pipeline that does
        // anyway (a rejected generator, an injected fake) must not be the reason
        // a gesture the user made goes unanswered.
        broke = err;
      } finally {
        // ANYTHING THE PIPELINE NEVER ANSWERED FOR BECOMES A REFUSAL CHIP, never
        // a hole: a placeholder must not sit in the tray claiming a file is
        // still on its way, and removing it outright — what stood here — is the
        // dropped picture vanishing with no answer at all (Bugbot, PR #1064).
        // …unless the tray was discarded meanwhile: its placeholders are gone
        // and a refusal chip would be a new attachment on a sent message.
        const unspent = epoch.current === began ? ids.slice(i) : [];
        if (unspent.length && alive.current) {
          const why = broke ? " (" + errText(broke) + ")" : "";
          const refused = new Map<string, Attachment>(
            unspent.map((id, n) => [
              id,
              {
                id,
                kind: "file",
                view: null,
                name: files[i + n]?.name || "attached file",
                viewNote: "not attached: it could not be saved" + why,
                why: "could not be saved",
              },
            ]),
          );
          commit((prev) => prev.map((s) => refused.get(s.id) ?? s));
        }
      }
    },
    [api, commit],
  );

  const addPaths = useCallback(
    async (paths: readonly string[]): Promise<() => void> => {
      const noop = () => {};
      if (!paths.length) return noop;
      const began = epoch.current;
      const added = await api.attachPaths([...paths]);
      if (!alive.current || epoch.current !== began) {
        // Gone, or emptied for a message already sent (`discard`) — which is
        // also how a peek's draft re-seed racing a Board drop is kept from
        // putting the just-sent files back.
        for (const att of added) api.revoke(att);
        return noop;
      }
      if (!added.length) return noop;
      commit((prev) => [...prev, ...added]);
      // WHAT THIS CALL — AND ONLY THIS CALL — PUT IN THE TRAY. `newId()` mints
      // a fresh id per attachment, so this set is never confused with another
      // call's chips even when the paths are identical (Bugbot #4028927464): a
      // caller who decides this restore is stale removes exactly these, never
      // the whole tray, and never touches the epoch — a second, newer restore
      // may still be mid-flight on the same tray and must not be aborted or
      // stripped by this one's cleanup.
      const ids = new Set(added.map((a) => a.id));
      let reverted = false;
      return () => {
        if (reverted) return;
        reverted = true;
        for (const att of live.current) if (ids.has(att.id)) api.revoke(att);
        commit((prev) => prev.filter((s) => !ids.has(s.id)));
      };
    },
    [api, commit],
  );

  const remove = useCallback(
    (att: Attachment) => {
      api.revoke(att);
      commit((prev) => prev.filter((s) => s !== att && s.id !== att.id));
    },
    [api, commit],
  );

  const discard = useCallback(() => {
    // Ready chips are revoked here; anything still in flight is answered by the
    // epoch bump — every async path above checks it on landing (see `epoch`).
    epoch.current += 1;
    for (const att of live.current) if (!att.pending) api.revoke(att);
    commit(() => []);
  }, [api, commit]);

  const take = useCallback(
    (lead: readonly Attachment[] = []): OutgoingAttachments => {
      const mine = live.current.filter((s) => !s.pending);
      // A pending chip is not part of THIS message: its bytes are still on their
      // way, so it stays in the tray for the next one rather than riding as a
      // half-attachment.
      commit((prev) => prev.filter((s) => s.pending));
      // FIRST in the list: the overview is the picture the annotations block
      // tells the model to read (T:16549).
      // A PAGE'S SCREENSHOT OF THE VIEW ITS OVERVIEW SHOWS stays off this
      // send (D1575, pictures of pages only): the badged overview is the same
      // picture. Off the wire and the receipts only — it stays in `items`, so
      // a send that fails hands it back and the retry decides again.
      const shown = paged ? shotsShownByOverview(lead, mine) : null;
      const sending = [...lead, ...(shown?.size ? mine.filter((s) => !shown.has(s.id)) : mine)];
      if (!sending.length) return { blocks: [], readDirs: [], receipts: [], items: [] };
      const block = paneShotBlock(api.toWire(sending), paneNoun, paged);
      return {
        blocks: block ? [block] : [],
        readDirs: shotsDir
          ? api.readDirs(sending, shotsDir)
          : api.readDirsFor(sending),
        receipts: sending.map((s) => api.receiptFor(s)),
        // The tray's own only: `lead` is nobody's to give back.
        items: mine,
      };
    },
    [api, paneNoun, shotsDir, commit, paged],
  );

  const giveBack = useCallback(
    (back: readonly Attachment[]) => {
      if (!back.length) return;
      // The chat this send belonged to is gone, and the pictures it was carrying
      // have no tray to come back to.
      if (!alive.current) {
        for (const att of back) apiRef.current.revoke(att);
        return;
      }
      commit((prev) => [...back, ...prev]);
    },
    [commit],
  );

  return { items, capturing, saving, refusal, capture, addFiles, addPaths, remove, take, giveBack, discard };
}
