// THE `#anncta` GROUP: the three controls that act on the PREVIEW rather than on
// the draft — Screenshot · Comment · Annotate (T:3975-4000 markup, CSS
// T:195-320).
//
// The camera was a pill beside Send in both composers and moved up here on
// 2026-08-27, because it acts on the pane like its two neighbours; the picture it
// takes still lands as a chip above the composer, where the message is. The
// order is Screenshot first (Akshil, 2026-09-04).
//
// WHERE the group lives is a layout question and the answer is the pane's
// (`pickerHost`, pane/LeftModePicker): the strip is the one row BOTH narrow views
// keep, and the wide layout's chat column keeps it too — so the group renders
// once, in the chat column's strip, and the narrow CHAT view hides the two seats
// whose pane is parked off screen there: the camera (T:3823 `body.view-chat
// .viewshot`, nothing to photograph) and Comment (T:3822 `body.view-chat #annbtn`,
// nothing to pin onto). Annotate stays — a spoken walkthrough is about the app
// the reader is describing, not about what is currently on screen.
//
// PR3 gave Comment and Annotate their handlers. Three rules that are the whole
// of this file's own behaviour:
//
//   * ONE SEAT, THREE SPOKEN NAMES for Comment and exactly ONE DRAWING
//     (T:7695 `annBtnName`): the `aria-label`/`title` become the arm, the ✓ Done
//     that sends the round, and the resting name a walkthrough leaves it with —
//     while the glyph and the visible word never change, because a seat that
//     re-widths shuffles this whole right-anchored row on every toggle (T:7689).
//     The accent fill says armed; the way OUT is the bar's ■/✓, never a
//     neighbouring seat.
//   * ABSENT BEATS DEAD: with nothing to annotate all three seats are HIDDEN,
//     not disabled (T:238-241, 8447) — a dead row of three is worse than a row
//     that is not there.
//   * INERT IS SPOKEN, not only drawn (`seatsAria`, T:6816): the stylesheet dims
//     the camera and the mic while a comment round is armed
//     (`.c-anncta:has(.c-annbtn.on) .c-viewshot`, T:320) and `aria-disabled`
//     says the same thing to a reader who cannot see the dimming.
import "../styles/chat.css";

import { useCallback, useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@platform/shadcn/ui/popover";

import {
  ANN_ARMED_TITLE,
  ANN_DONE_CHORD,
  COMMENT_SEAT_WHILE_RECORDING,
  COMMENT_SEAT_WHILE_SETTLING,
  seatsAria,
  walkthroughOwns,
  type AnnMode,
} from "../ann";
import { useDismissOnWindow } from "./useDismissOnWindow";
import {
  annIdleTitleFor,
  annotateLabelFor,
  shotLabelFor,
  type PaneNoun,
} from "../pane/paneUrl";

export interface AnnStripProps {
  /** "preview" for a file target, "app" for a project — every label names it. */
  paneNoun: PaneNoun;
  /** No pane at all: the buttons are HIDDEN, not disabled. The sidebar layout's
   *  case, where the target is the host's content pane and the host may be
   *  showing something unmarked — "absent beats dead" (T:238-241). */
  shown: boolean;
  /**
   * Whether the pane the CAMERA photographs is on screen. Its own flag and not
   * part of `shown`, because T's narrow rule takes exactly one seat away:
   * `body.view-chat .viewshot` (T:3823) parks the preview off screen, so there
   * is nothing to photograph — while Comment and Annotate act on a pane that is
   * still there, one toggle away, and are the reason that row is the ONE row the
   * narrow rules never hide.
   */
  cameraShown?: boolean;
  /**
   * Whether the pane the COMMENT seat pins onto is on screen. T's narrow rule
   * is the camera's twin — `body.view-chat #annbtn { display: none }` (T:3822)
   * — and for the same reason read one step further: with the preview parked off
   * screen there is nothing to arm against, and arming anyway puts the framed
   * document's capture-phase click swallower live over a pane the reader cannot
   * see. `useNarrowView`'s `onArriveChat` disarms on ARRIVAL; only absence
   * stops a FRESH arm afterwards, keyboard included.
   *
   * A prop rather than a CSS rule because this file owns which seats show, and
   * `useFitStrip` then measures a node set that is stable for the layout it is
   * folding.
   */
  commentShown?: boolean;
  /** A capture is in flight (`shotBusy`): the button says so by going inert, and
   *  the guard in the handler is the belt to that braces — a keyboard user can
   *  still reach a control a poll has not caught up with (T:11265). */
  capturing: boolean;
  /**
   * A PENDING SCHEDULED MESSAGE HOLDS THIS CHAT (P4R1-2, Akshil, 2026-09-10:
   * "Screenshot/Comment/Annotate seats disabled too while blocked").
   *
   * All three seats END IN THE COMPOSER — a picture lands as a chip above the
   * box, a comment round and a walkthrough both send their notes through it —
   * and the composer is shut for as long as the block holds. So a live seat here
   * is an invitation to gather work that has nowhere to go; the reason is on the
   * banner directly below, which is why these carry no second wording of it.
   *
   * DISABLED, not hidden. "Absent beats dead" is this file's rule for a seat
   * with no PANE to act on (`shown`, `capable`) — a permanent fact about the
   * host. A block is a wait, measured in minutes, and a row that loses three
   * buttons and grows them back is a row that moved under the reader's hand.
   */
  blocked?: boolean;
  /**
   * THE PAGE CANNOT BE ACTED ON, and this says why (the workspace panel's
   * chat, SPEC §56 WS-55; Akshil, 2026-12-02: "on Home or Settings page etc.
   * don't hide the icons"): a system page, a page still loading, a view with
   * nothing to mark. All three seats are drawn DISABLED, titled with it —
   * `blocked`'s face with a reason. Absent everywhere else.
   */
  disabledWhy?: string;
  /** The camera's capture under way, drawn on its seat ("Capturing…" /
   *  "Saving…", the glyph pulsing — which is what a folded seat still shows).
   *  Absent: the seat only goes inert while `capturing`, as before. */
  shotFace?: { capturing: boolean; saving: boolean };
  onScreenshot(): void;
  /** T:6122 `annCapable` — nothing to annotate: all three seats go, the camera
   *  included, because the pane it would photograph is the pane there is none
   *  of (T:8447). Defaults to `true`, so a host that knows nothing of the
   *  annotation subsystem still gets its camera. */
  capable?: boolean;
  /** The mode machine's one value (`useAnnotations().mode`). */
  mode?: AnnMode;
  /** `annOn` (`useAnnotations().armed`) — the reader's mode, as against the
   *  recorder's phase. Defaults to `mode !== "off"`, which is right in every
   *  state but an Esc'd settle; see the derivation in the body. */
  armed?: boolean;
  /** T:8329 — the Comment seat: arm from rest, ✓ Done while armed, inert while a
   *  walkthrough records. Absent → the seat renders disabled, which is the shape
   *  a host without the subsystem gets. */
  onComment?(): void;
  /**
   * The Annotate seat, which is `ann/RecControls` — ONE control with four faces
   * (mic · pulsing stop · "Stopping…" · "Transcribing…") whose names and glyphs
   * belong to the recorder's own state machine and not to this row. Handed in as
   * a node rather than reimplemented here for exactly that reason: this file
   * owns WHERE the seat is, `RecControls` owns what it says.
   */
  recSeat?: React.ReactNode;
  /**
   * ONE SEAT FOR COMMENT AND ANNOTATE (the task head's tools; Akshil,
   * 2026-12-03: "these two should be combined into one icon button with a
   * chevron to change between them"). The seat shows the reader's last pick
   * (remembered), the chevron beside it opens a two-row menu, and picking a
   * row starts that mode and makes it the seat. While a mode is on, the seat
   * is that mode's (✓ Done / ■ stop) and the chevron rests. Absent: the two
   * seats stand apart, as everywhere else.
   */
  combined?: boolean;
  /** Start a walkthrough (the recorder's begin) — the menu's Annotate row.
   *  Needed with `combined`; the seat's own press is `recSeat`'s. */
  onAnnotate?(): void;
  /** The mic can record here (the host's audio probe). False: the combined
   *  seat never shows Annotate (its seat draws nothing) and the menu's row is
   *  disabled. Defaults to true. */
  annotateAvailable?: boolean;
  /** The recorder would take a new start now (its state is "off": not
   *  starting, cancelling, stopping or transcribing). False: the menu's
   *  Annotate row is disabled, so a pick never lands on an inert seat
   *  (Bugbot / CodeRabbit, PR #2669). Defaults to true. */
  annotateReady?: boolean;
}

export type AnnPick = "comment" | "annotate";
const ANN_PICK_KEY = "fused-render.ann-pick";

/** The reader's last pick in the combined seat, per browser (a convenience:
 *  storage refused or empty reads as Comment). */
export function readAnnPick(): AnnPick {
  try {
    return localStorage.getItem(ANN_PICK_KEY) === "annotate" ? "annotate" : "comment";
  } catch {
    return "comment";
  }
}
function writeAnnPick(pick: AnnPick): void {
  try {
    localStorage.setItem(ANN_PICK_KEY, pick);
  } catch {
    /* a convenience only */
  }
}

/** Which seat the combined control shows: while the READER is in a mode
 *  (`armed`), that mode's seat — a walkthrough's stop / status, else the
 *  Comment seat (a comment round, live or paused); out of every mode (an
 *  Esc'd settle included, so a new comment round can start), the pick — and
 *  Comment when the mic cannot record. Pure. */
export function annSeatShown(mode: AnnMode, armed: boolean, pick: AnnPick, annotateAvailable = true): AnnPick {
  if (armed) return walkthroughOwns(mode) ? "annotate" : "comment";
  return annotateAvailable ? pick : "comment";
}

const BubbleGlyph = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path d="M13.5 2.5h-11a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h2.5v2.9l3.4-2.9h5.1a1 1 0 0 0 1-1v-7a1 1 0 0 0-1-1z" />
  </svg>
);
const MicGlyph = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <rect x="6" y="1.5" width="4" height="7.5" rx="2" />
    <path d="M3.5 7.5a4.5 4.5 0 0 0 9 0" />
    <line x1="8" y1="12" x2="8" y2="14.5" />
  </svg>
);

/** THE COMBINED SEAT'S CHEVRON AND MENU: Comment and Annotate, the pick
 *  checked; a row starts its mode. */
function AnnPickMenu({
  pick,
  disabled,
  commentOk,
  annotateOk,
  onPick,
}: {
  pick: AnnPick;
  disabled: boolean;
  commentOk: boolean;
  annotateOk: boolean;
  onPick(pick: AnnPick): void;
}) {
  const [open, setOpen] = useState(false);
  // A press inside the page's frame never reaches Base UI's outside-press:
  // the window's blur closes the menu (TaskGitMenu's rule).
  const close = useCallback(() => setOpen(false), []);
  useDismissOnWindow(open, close);
  const rows: Array<{ id: AnnPick; word: string; hint: string; ok: boolean; glyph: React.ReactNode }> = [
    { id: "comment", word: "Comment", hint: "Click a spot and type", ok: commentOk, glyph: <BubbleGlyph /> },
    { id: "annotate", word: "Annotate", hint: "Talk while you click", ok: annotateOk, glyph: <MicGlyph /> },
  ];
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            className="c-annchev"
            aria-label="Comment or annotate"
            title="Comment or annotate"
            disabled={disabled}
          />
        }
      >
        <ChevronDown aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="end"
        sideOffset={6}
        aria-label="Comment or annotate"
        className="c-overlay chat-worktree-pop c-annpick-pop w-auto gap-0 rounded-[10px] bg-[var(--c-panel)] p-1 text-[var(--c-fg)] shadow-none ring-0"
      >
        {rows.map((r) => (
          <button
            key={r.id}
            type="button"
            className={"chat-worktree-row c-annpick-row" + (r.id === pick ? " is-picked" : "")}
            aria-current={r.id === pick ? "true" : undefined}
            disabled={!r.ok}
            onClick={() => {
              setOpen(false);
              onPick(r.id);
            }}
          >
            <span className="c-annpick-glyph">{r.glyph}</span>
            <span className="c-annpick-words">
              <span className="chat-worktree-name">{r.word}</span>
              <span className="c-annpick-hint">{r.hint}</span>
            </span>
            {r.id === pick ? <Check className="c-annpick-check" size={13} aria-hidden="true" /> : null}
          </button>
        ))}
      </PopoverContent>
    </Popover>
  );
}

/** T:8114 `#anncta.busy` — a stop or a discard is in flight: the class the
 *  stylesheet's inert faces and its status label both hang off. */
function ctaClass(mode: AnnMode): string {
  const busy = mode === "settling" || mode === "transcribing";
  return "c-anncta" + (busy ? " busy" : "");
}

/** THE CAMERA, on its own: the strip's first seat, and — on a canvas page's
 *  node chat, which has no strip (`_noann=1`) but does have a picture to take
 *  (`canvasShot`) — the one seat drawn beside the ⋮ instead. One markup so the
 *  two read as the same button. Wrap it in `.c-anncta` to get the seat's face. */
export function ScreenshotSeat({
  label,
  inert = false,
  disabled = false,
  capturing = false,
  saving = false,
  onClick,
}: {
  label: string;
  /** `aria-disabled` without `disabled`: the seat stays readable to a reader. */
  inert?: boolean;
  disabled?: boolean;
  /** The shutter is open: the word turns to "Capturing…" so a shot that takes
   *  seconds (a host's picture of its workbench) is seen to be under way. */
  capturing?: boolean;
  /** …and then "Saving…" while the picture goes to the shots dir. */
  saving?: boolean;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      className={"c-viewshot" + (capturing ? " is-capturing" : "")}
      aria-label={label}
      title={label}
      aria-disabled={inert ? "true" : "false"}
      aria-busy={capturing ? "true" : "false"}
      disabled={disabled}
      onClick={onClick}
    >
      <ScreenshotGlyph capturing={capturing} saving={saving} />
    </button>
  );
}

/** The seat's face — glyph and word — for a trigger that is not this button. */
export function ScreenshotGlyph({
  capturing = false,
  saving = false,
}: {
  capturing?: boolean;
  /** The second half of a host shot: taken, now being saved. */
  saving?: boolean;
}) {
  return (
    <>
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path
          d="M2.6 5.4h2.1l1-1.6h4.6l1 1.6h2.1a1 1 0 0 1 1 1v5.6a1 1 0 0 1-1 1H2.6a1 1 0 0 1-1-1V6.4a1 1 0 0 1 1-1Z"
          strokeLinejoin="round"
        />
        <circle cx="8" cy="9" r="2.4" />
      </svg>
      <span className="c-lbl">{saving ? "Saving…" : capturing ? "Capturing…" : "Screenshot"}</span>
    </>
  );
}

export function AnnStrip({
  paneNoun,
  shown,
  capturing,
  blocked: blockedProp = false,
  disabledWhy = "",
  shotFace,
  onScreenshot,
  cameraShown = true,
  commentShown = true,
  capable = true,
  mode = "off",
  armed: armedProp,
  onComment,
  recSeat,
  combined = false,
  onAnnotate,
  annotateAvailable = true,
  annotateReady = true,
}: AnnStripProps) {
  const [pick, setPickState] = useState<AnnPick>(readAnnPick);
  const setPick = useCallback((next: AnnPick) => {
    setPickState(next);
    writeAnnPick(next);
  }, []);
  if (!shown || !capable) return null;
  const blocked = blockedProp || !!disabledWhy;
  // `annOn`, which is NOT `mode !== "off"` in one window: Esc during
  // Stopping…/Transcribing… takes the reader out of the mode while the recorder
  // goes on settling, so `mode` still reads "transcribing". T:7653-7660 hangs
  // `.on`, `aria-pressed` and `disabled` off `annOn` for exactly that reason —
  // the seat belongs to the reader's mode, not to the recorder's phase. The
  // fallback keeps a host that hands us only a mode on the old derivation.
  const armed = armedProp ?? mode !== "off";
  const aria = seatsAria(mode, armed);
  // T:7673 / 7701 — the seat's NAME, and while a walkthrough owns the mode the
  // recorder's own two names for it (`rec.ts`), so "one mode at a time" is
  // written once. The visible WORD is the static "Comment" in every state: a
  // label that changes width makes the whole right-anchored row shuffle on
  // every toggle (T:7689).
  //
  // The recorder's two names are gated on `armed` for the same reason as the
  // rest: once the reader has Esc'd out, the settle is the ANNOTATE seat's
  // status to carry and this seat is idle again, so it says so (T:7660's
  // `annSetMode(false)` restores `annIdleTitle()` there).
  const seat =
    armed && mode === "recording"
      ? COMMENT_SEAT_WHILE_RECORDING
      : armed && (mode === "settling" || mode === "transcribing")
        ? COMMENT_SEAT_WHILE_SETTLING
        : armed && mode === "comment"
          ? {
              // The chord rides in the SPOKEN name, where the seat's changing
              // word already lives — the visible "Comment" never moves (T:7689),
              // and the title below is the sentence that teaches it in full.
              label: `Done — send the notes and finish commenting (${ANN_DONE_CHORD})`,
              title: ANN_ARMED_TITLE,
            }
          : {
              label: annotateLabelFor(paneNoun),
              // The shared helper, not a literal: T extracted `annIdleTitle`
              // (T:7505-7508) precisely because two writers spelled this
              // sentence out and the first disarm threw the kind-correct noun
              // away. Its armed twin is already an export; this one now is too.
              title: annIdleTitleFor(paneNoun),
            };
  // Both glyphs and both words are in the markup and NEITHER SPARE IS
  // EVER SHOWN — T:296 hides the check and "Done" with no `.on`
  // override anywhere, because a seat whose glyph or label is swapped
  // re-lays the row out on every transition (T:3992, T:7689), and this
  // row is right-anchored beside the ⋮. The seat's SPOKEN name does
  // change (`seat.label` above, T:7695 `annBtnName`); its drawing does
  // not, and the accent fill is the mode's one visible signal. The
  // spare nodes stay for T's own reason: baked-in markup the stylesheet
  // picks from, never a JS glyph swap.
  const commentSeatNode = commentShown ? (
    <button
      type="button"
      className={"c-annbtn" + (armed ? " on" : "")}
      aria-pressed={armed ? "true" : "false"}
      aria-label={disabledWhy || seat.label}
      aria-disabled={aria.comment || blocked ? "true" : "false"}
      title={disabledWhy || seat.title}
      disabled={!onComment || aria.comment || blocked}
      onClick={onComment}
    >
      <svg className="c-cmt-bubble" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M13.5 2.5h-11a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h2.5v2.9l3.4-2.9h5.1a1 1 0 0 0 1-1v-7a1 1 0 0 0-1-1z" />
      </svg>
      <svg className="c-cmt-done" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M2.5 8.5l3.5 3.5 7-8" />
      </svg>
      <span className="c-lbl c-cmt-word">Comment</span>
      <span className="c-lbl c-done-word">Done</span>
    </button>
  ) : null;
  // THE COMBINED SEAT: the live mode's seat, else the pick, then the chevron.
  // The chevron rests while a mode is on (its seat is the way out) and while
  // the chat is blocked; each menu row follows its own seat's gate.
  const shownSeat = annSeatShown(mode, armed, pick, annotateAvailable);
  // The chevron rests while the READER is in a mode (its seat is the way
  // out); an Esc'd settle leaves it free, as the separate seats are.
  const busy = armed;
  const combinedSeat = (
    <span className="c-annsplit">
      {shownSeat === "comment" ? commentSeatNode : recSeat}
      <AnnPickMenu
        pick={pick}
        disabled={busy || blocked}
        commentOk={!!onComment && commentShown && !aria.comment && !blocked}
        annotateOk={!!onAnnotate && annotateAvailable && annotateReady && !aria.annotate && !blocked}
        onPick={(next) => {
          setPick(next);
          if (next === "comment") onComment?.();
          else onAnnotate?.();
        }}
      />
    </span>
  );
  return (
    <div className={ctaClass(mode)}>
      {cameraShown ? (
        <ScreenshotSeat
          label={disabledWhy || shotLabelFor(paneNoun)}
          inert={aria.screenshot || blocked}
          disabled={capturing || aria.screenshot || blocked}
          {...(shotFace ? { capturing: shotFace.capturing || shotFace.saving, saving: shotFace.saving } : {})}
          onClick={onScreenshot}
        />
      ) : null}
      {combined ? (
        combinedSeat
      ) : (
        <>
          {commentSeatNode}
      {recSeat ?? (
        // The shape a host without the recorder gets. The seat is in the row in
        // every state (Akshil, 2026-09-06), so it renders dead rather than
        // letting the row grow a button later under the reader's hand.
        <button
          type="button"
          className="c-annrec"
          aria-pressed="false"
          aria-label="Annotate with a spoken walkthrough"
          title="Annotate with a spoken walkthrough — talk while you click, and each click becomes a note"
          disabled
        >
          <svg className="c-rec-mic" viewBox="0 0 16 16" aria-hidden="true">
            <rect x="6" y="1.5" width="4" height="7.5" rx="2" />
            <path d="M3.5 7.5a4.5 4.5 0 0 0 9 0" />
            <line x1="8" y1="12" x2="8" y2="14.5" />
          </svg>
          <span className="c-lbl">Annotate</span>
        </button>
      )}
        </>
      )}
    </div>
  );
}

export default AnnStrip;
