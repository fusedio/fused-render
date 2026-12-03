# `ann/` — the annotation subsystem (PR3)

Source of truth: `.claude-design/inventory/02-annotations-narrow.md` (`T`
cites point at the retired `templates/claude/template.html`, whose behaviour
the React chat, `apps/claude/ClaudeChat.tsx`, now carries). `useAnnotations()` is the door;
everything else is a piece it wires. Voice recording (`rec*`, `transcribe*`)
plugs in through the `AnnRecorder` seam in `types.ts`.

## What the integrator must wire

1. `ui/AnnStrip` — drop `disabled` on the two seats: Comment → `onCommentSeat()`
   (arm / ✓ Done / inert while recording), Annotate → the recorder's begin/end.
   `aria-pressed` from `mode`, `aria-disabled` from `seatsAria(mode)`, and both
   seats plus the camera HIDDEN (not disabled) when `capable` is false (T:8447).
2. `ui/AttachTray` — pass `<AnnChips items={chips} onEdit={editNote}
   onRemove={removeNote} />` as `children`; the tray already renders them first.
3. `pane/AppPane` — `onFrameLoad={onFrameLoad}`; hand `.c-leftview` to
   `<AnnPins stage={…} onBind={bindPins} />` and mount `<AnnBar …
   barRef={bindBar} />` as the row before it (`.c-left` is the flex column).
4. `pane/useNarrowView` — `onArriveChat={arriveNarrowChat}` (T:8940),
   `onRemeasure={remeasure}`; `pane/useSplit` — `onDragTick={remeasure}`.
5. `pane/AppPane.enterNoPane` — `clearAnnotations` (step 1a), `render` (1b),
   `annSetMode: setMode` (2), `rescueComposer` (5).
6. `ClaudeChat` — mount `<AnnPopover handlers={…} popRef={bindPop} />` in the
   chat column (its parked seat); claim Escape with `onEscape` after the shot
   viewer; toggle `.chat-root.annlock` from `locked` and disable ← Chats.
7. The send path — `await overviewForSend()`, put its `notes` through
   `protocol/wire.formatAnnotations`, attach the overview as an `overview`
   `Attachment`, then `markSent(notes)` / `unmarkSent(notes)` on failure, and
   `resolveSent()` when a run that carried notes ends cleanly (T:10608).
8. Host props: `annotateTarget` (hosted), `parentDocument` (XO overlay only),
   `page` (pages — see below), `composerHome`, `canSend`
   (`activeRun || !sending`), `autoSubmit`, `viewerOpen`, `onXOArm` (tab
   share when the native shot is off).

## Pages (SPEC §56 WS-55)

The workspace panel's chat marks whatever page the ACTIVE TAB shows, which
is not its own pane. `ClaudeChat` takes `annotatePage` (its presence is the
"foreign posture" switch) beside `annotateTarget`; in that posture
`annotateTarget` feeds only this subsystem and the camera, never the
app-state reads, and the tools are not in the chat's composer: `ClaudeChat`
draws the chat's own three seats (`ui/AnnStrip`) as its head's `tools` seat, in
row 1 right before the ⋮ (shell/TaskHead; D1570). The camera photographs the
marked content frame only; on a page with none (Home, Settings, a folder
listing, a Git view — `AnnPage.kind` "page"), one still loading, or a view with
nothing to mark, the three are drawn disabled, never hidden. While a round is
on there, the shown chat draws the mode bar in the host's row above the tab
(`pageBarHost`): `paintBar` with `warning`, the page bar's own handlers.

`useAnnotations({ page })` turns pages on: `store.add` stamps every new note
with `page` / `pageLabel` / `pagePath` / `pageKind`, a file's view
(`pageMode`, the view's display name) and a canvas's selected node
(`pageNode`). A point note on a canvas also asks which node is UNDER its
click (`node-at.ts`, D1574): `createNodeAtLookups` sees every store change,
asks the canvas page (`fused-canvas-node-at`, relayed by CanvasWorkspace to
the workbench) for a FRESH note on the canvas page on screen, or one whose
point moved, and patches `pageNodeAt` / `pageNodeAtKind` /
`pageNodeAtFolder` on when the answer lands (still there, unsent, same
point); a page that never answers is not asked again until it reloads, and
`overviewForSend` waits, bounded, for lookups still out. And `ann/pages` answers "is this note
on the page on screen" for the pin paint, the chip editor's placement, the
chips' page caption and the send's split (`splitByPage`: the page on screen
is photographed, every other page's notes go with `ANN_OFFSCREEN_OTHER_PAGE`).
A note with no `page` belongs to whatever target there is. Omit `page` and
nothing changes.

With `page`, the mode machine is built with `pausesWithoutTarget`: a target
that goes (a tab with nothing to mark) leaves a live walkthrough recording
(`targetGone`) and a target that comes back does not end it (`bootFromParam`
with "2"); a comment round disarms with `annmode` left at "1" and re-arms, pins
and all, on the next markable page; `done` writes "0" even with no target, so
a round finished on a system page stays finished, and `notesDiscard` throws a
PAUSED round's notes and writes "0" too (the host bar's trash). Switching tabs
mid-round simply follows (D1570: no question).

Stage 2 (same section of the SPEC), all gated on `page`:

* `pageUrl` — each note also keeps the page's in-app address (`AnnPage.url`);
  `AnnChips` takes `onShowPage`, and a chip of another page calls it instead of
  editing. `pageUrl` never goes on the wire.
* `useAnnotations({ destination })` — the mode bar's dim "→ <chat>" (`.dest`,
  built by `paintBar` only when the getter answers; folded first by `t0`,
  `geometry.destFolds`).
* Owner-document keys — with `page`, `onEscape` / `onDoneChord` are also bound
  (capture) on the target frame's OWNER document, re-pointed by the paint,
  removed on unmount and on the hosted teardown.

Stage 3, a picture kept per page (SPEC §56 WS-56), also gated on `page`:

* `page-shots.ts` — `createPageShots` keeps, per page key, the raw bitmap of
  that page plus each pending note's spot in it (`overview.spotsFor`), and the
  letter each pin wore then. It is never lettered: a letter is the note's place
  in the whole list and moves when a note is removed. It retakes
  `PAGE_SHOT_DELAY_MS` (40 ms) after that page's notes change, only while that
  page is on screen, waits behind a send's own capture, and frees a page's
  picture when it has no unsent note left.
* `useAnnotations` builds it when `page` is present (`take` = `spotsFor` +
  `capturePaneBitmap` under `PAGE_SHOT_BUDGET_MS`, the tab-share strategy
  off) and calls `touch()` from `store.subscribe`.
* `overviewForSend` now returns `{ notes, overview, page?, others? }`: `page`
  is the page `overview` is of; `others` has one `PageOverview` per other page
  with a kept picture, encoded by `shots/capture.encodeShot` from the kept
  bitmap with `badgesFromSpots(group, shot.spots, ANN_OFFSCREEN_AFTER_PICTURE)`.
  At most `ANN_PAGE_PICTURES_MAX` pages per message (the shown page first, then
  newest notes); a page with no kept picture keeps `ANN_OFFSCREEN_OTHER_PAGE`,
  one beyond the cap gets `ANN_OFFSCREEN_PAGE_CAP`. `ClaudeChat.takeAnnotations`
  uploads each and names them for their page.
* View signatures (D1575): the live overview (`viewSig` on the result) and
  each kept picture (`PageShotTaken.viewSig`, on `others`) say which view of
  their page they show (`shots/view-sig`, read as the capture starts and
  dropped to unknown if the view moved before it came back), and
  `useAttachments.take` leaves a camera screenshot of the same page and view
  off the send.

The glitch round (D1567), still gated on `page`:

* `AnnPage.tab` — the host's tab id (never stamped).
* `store.pageStamp(page)` — the one spelling of a note's page fields; `add`
  uses it for the page on screen, and the note card stamps its DRAFT with it
  when it opens, so a note keeps the page its anchor is on.
* `page-shots` `lease(page)` — a send holds a kept picture while it encodes
  it; a newer picture or a prune frees it only once the lease ends.
  `overviewForSend` photographs the page on screen first, then encodes the
  others under a lease each.
* The chat (not this directory) draws the tools disabled while a markable
  page's frame is not marked (AnnStrip `disabledWhy`) and registers a
  leave guard while notes or a round are held (`ui/leave-ask`).

Review round 2 (D1568):

* `stow()` / `reload()` and `chat-notes.ts` — a chat left IN PLACE (its own
  ← Chats or a recent row) hands its unsent notes back (round ended, card
  closed, a walkthrough keep-only stopped); `ClaudeChat` keeps them per chat
  for the mount's life and clears `annotations`/`annmode` for the next chat,
  which `reload`s its own.
* `page-shots` `epoch` — a capture during which the page on screen changed at
  all (the hook counts every change it sees in `pageNow`) is not kept.
* `pictureOtherPages` — the other pages' pictures; the live picture takes a
  seat only with an image.

Kept chats over one frame (PR #2616, gated on `page`): the panel keeps
several chats mounted and hands the hidden ones no target, so instances take
turns on one tab frame without unmounting. `useAnnotations` passes
`createAnnTarget({ shared, layerOwner, onRelease })`: a target that goes
releases everything this instance put on the page (frame `load` listener,
document wiring, observer, layer host, then `onRelease` — card, margin,
picker, owner keys); a target that arrives adopts even over another's flags
(remove-before-add, on the frame via `__fusedAnnWatchOff` as on the document
via `__fusedAnnOff`); every teardown is owner-checked (`removeLayer(doc,
owner)`, `createBarPush(owner)`); a layer host removed under us repaints at
once. `ClaudeChat` polls the target in the commit that shows or hides it.

Not ported here (owned elsewhere, by design): `paneview` (`pane/useNarrowView`),
the encode ladder and the badge draw (`shots/`), the annotations stanza grammar
(`protocol/wire.ts`), and the recorder itself.

## Wired (PR3 integration)

All eight are live in `ClaudeChat.tsx`. Three seams the list above did not
anticipate, and where they went:

* `popHandlers` — the card's commit / close / delete all read the DRAFT, which
  is the coordinator's own state, so they come OUT of `useAnnotations` rather
  than being assembled by the integrator.
* `recMark` / `recMarkPoint` — a walkthrough's click is the RECORDER's write
  (`ann/rec.ts` mints the id and the `t` the transcript is matched against), so
  the click handler asks it first and falls back to the store's own writer.
* `shots/attach.attachOverview` now UPLOADS a capture instead of taking one:
  the badge points are `ann/overview`'s to compute, and a second capture would
  photograph a pane that had moved on between the two. `captureAndAttachOverview`
  is the one-call form for a caller with badges and no picture yet.

`setRecStart` is GONE (PR3 review 2): with `recMark` wired the recorder owns
every stamp, and the seam's only readers were the store's own fallback marks —
which stamped an absolute `performance.now()` against a `recStart` nothing ever
wrote. `mark`/`markPoint` now write no `t` at all, which is the honest answer
for a click with no recording behind it.
