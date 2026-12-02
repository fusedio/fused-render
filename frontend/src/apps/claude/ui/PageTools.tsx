// THE PAGE TOOLS AT THE STRIP'S RIGHT END (SPEC §56 WS-51; owner, 2026-12-02).
//
// The workspace panel's chat marks whatever page the ACTIVE TAB shows, and its
// Screenshot / Comment / Annotate now sit where the tabs are — the right end of
// the tab strip, the top-right corner of the left pane — rather than in a row
// inside the composer. The state is all the chat's (`ClaudeChat`: the
// annotation hook, the camera, the recorder, the schedule block), so this is
// drawn BY the chat and portaled into an empty slot the host's strip keeps for
// it: one component tree, React's events through the portal, nothing copied
// into the host.
//
// Out of `.chat-root`, so none of the chat's own css or `--c-*` tokens reach
// it: it wears the SHELL's look (`styles/workspace.css`, `.ws-tools*`) — the
// strip's height, radius, hover tint and text colour.
//
// Three things the slot can show, decided by the chat (`PageToolsShow`):
//   * "tools" — a page with something to mark: the camera, and the Comment
//     split button (its left half arms / is ✓ Done; its chevron opens a small
//     menu: Comment, Annotate by voice). Through a walkthrough the split button
//     is the recorder's face: the stop with its live clock, then "Stopping…",
//     "Transcribing…" (`recSeatFace`, the head strip's own derivation).
//   * "paused" — a round is live or paused and the page has nothing to mark
//     (Home, Settings, a folder listing…): a quiet warning chip instead; with a
//     walkthrough recording, its face beside it, so the stop is never out of
//     reach.
//   * null — nothing (a page with nothing to mark and no round).
//
// NEVER A BLINK (owner, 2026-12-02: "it is glitchy"): a page that CAN be
// marked (a file, an app, a canvas) keeps its tools drawn while its content
// frame is not marked yet — a tab still loading, a file's view switching — but
// disabled (`wait`), and an armed round keeps its "Commenting" face through
// that gap (`held`). A view that never marks a frame keeps them disabled,
// titled as a view that cannot be commented on.
//
// WORDS WHEN THERE IS ROOM: every word is a `.ws-tools-word`, and the strip
// folds them while its tabs are short of room (`.ws-strip-bar.is-tight`,
// TabStrip `toolsTight`).
import { ChevronDown, Mic, MessageSquare, Camera, Square, TriangleAlert } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@platform/shadcn/ui/dropdown-menu";

import { ANN_ARMED_TITLE, ANN_DONE_CHORD, seatsAria, walkthroughOwns, type AnnMode } from "../ann";
import { recSeatFace } from "../ann/RecControls";
import type { RecSnapshot } from "../ann/rec";

export type PageToolsShow = "tools" | "paused" | null;

/** Why the tools are drawn but cannot act: the page can be marked but its
 *  content frame is not (yet) — "loading" for a beat, "unmarkable" once it has
 *  stayed so (a file view with nothing to mark). */
export type PageToolsWait = "loading" | "unmarkable" | null;

/** WHAT THE SLOT SHOWS for the page on screen (SPEC §56 WS-51) — pure. A page
 *  that can be marked always draws the tools, marked frame or not (`wait` says
 *  which); a system page draws the paused warning while a round is on, else
 *  nothing; no page, nothing. */
export function pageToolsShowFor(o: {
  page: { kind: "file" | "app" | "canvas" | "page" } | null;
  marked: boolean;
  roundOn: boolean;
  /** The frame has been missing long enough to call it a view with nothing to
   *  mark. */
  waitedOut: boolean;
}): { show: PageToolsShow; wait: PageToolsWait } {
  if (!o.page) return { show: null, wait: null };
  if (o.page.kind === "page") return { show: o.roundOn ? "paused" : null, wait: null };
  if (o.marked) return { show: "tools", wait: null };
  return { show: "tools", wait: o.waitedOut ? "unmarkable" : "loading" };
}

export interface PageToolsProps {
  show: PageToolsShow;
  /** The page the tools act on, by the strip's name for it. */
  pageName: string;
  /** `useAnnotations().mode` / `.armed`. */
  mode: AnnMode;
  armed: boolean;
  /** The page's frame is not marked (yet): every tool is drawn, disabled. */
  wait?: PageToolsWait;
  /** A comment round is on but disarmed for that gap (`annmode` still "1"):
   *  the Comment half keeps its "Commenting" face rather than blinking to idle
   *  and back. */
  held?: boolean;
  /** `createRecorder(...).snapshot()`. */
  rec: RecSnapshot;
  /** The machine can record at all (the capture probe): no voice item where it
   *  cannot — absent beats dead. */
  micShown: boolean;
  /** The camera's shutter is open / its picture is being saved. */
  capturing: boolean;
  saving: boolean;
  /** A pending scheduled message holds the chat: every tool is disabled. */
  blocked: boolean;
  onScreenshot(): void;
  /** The left half: arm from rest, ✓ Done while armed (`onCommentSeat`). */
  onComment(): void;
  /** The menu's "Annotate by voice": start a walkthrough. */
  onVoice(): void;
  /** The walkthrough's stop (the bar's ■). */
  onStopVoice(): void;
}

interface Named {
  label: string;
  title: string;
}

/** What each tool says and whether it can be pressed — pure, so the faces are
 *  tested without a DOM. */
export function pageToolsFace(p: Omit<PageToolsProps, "onScreenshot" | "onComment" | "onVoice" | "onStopVoice">) {
  const aria = seatsAria(p.mode, p.armed);
  const name = p.pageName || "this page";
  const wait = p.wait ?? null;
  // Disarmed for a frame that is not there yet, the round is still on: its
  // face holds. (A walkthrough's own face is the recorder's, below.)
  const commenting = (p.armed || (!!wait && !!p.held)) && !walkthroughOwns(p.mode);
  const recFace = recSeatFace(p.rec, { commentArmed: commenting, blocked: p.blocked });
  // THE WALKTHROUGH'S FACE replaces the comment control from the press to the
  // last word landing — the same states `RecControls` draws — WHILE IT OWNS
  // THE ROUND. Escape during Stopping…/Transcribing… leaves the mode with the
  // words still coming (`armed` false): a new comment round may start then
  // (`seatsAria`), so the Comment control comes back, the settle's status in
  // its title (review, PR #2616).
  const recLive = p.rec.state === "starting" || p.rec.state === "recording";
  const recording = recLive || (p.rec.state !== "off" && p.rec.state !== "cancelling" && p.armed);
  const settlingAside = !recording && p.rec.busy && p.rec.status ? p.rec.status : "";
  /** The title every tool wears while the frame is not marked. */
  const waitTitle =
    wait === "unmarkable"
      ? "This view of " + name + " can't be commented on — switch to another view"
      : wait === "loading"
        ? name + " is still loading"
        : "";
  const camera = {
    ...({
      label: "Screenshot " + name,
      title: "Screenshot " + name + " and attach it to this message",
    } satisfies Named),
    word: p.saving ? "Saving…" : p.capturing ? "Capturing…" : "Screenshot",
    // Inert while a round is armed (`seatsAria`): its picture would be of a
    // page with the bar over it.
    inert: aria.screenshot || p.blocked || !!wait,
    disabled: p.capturing || aria.screenshot || p.blocked || !!wait,
  };
  if (wait) camera.title = waitTitle;
  const comment: Named & { word: string; on: boolean; inert: boolean } = commenting
    ? {
        label: `Done — send the notes and finish commenting (${ANN_DONE_CHORD})`,
        title: ANN_ARMED_TITLE,
        word: "Commenting",
        on: true,
        inert: p.blocked || !!wait,
      }
    : {
        label: "Comment on " + name,
        title: settlingAside
          ? settlingAside + " The walkthrough's words are still coming — Comment starts a new round."
          : "Comment on " + name + ", then send the notes to Claude",
        word: "Comment",
        on: false,
        inert: aria.comment || p.blocked || !!wait,
      };
  if (wait) comment.title = waitTitle;
  const voice = {
    label: "Annotate " + name + " by voice",
    title: "Annotate " + name + " by voice — talk while you click, and each click becomes a note",
    shown: p.micShown,
    // The recorder's own rule for a press that would start one.
    inert: recFace.inert || recFace.live,
  };
  return {
    camera,
    comment,
    voice,
    // The chevron: nothing to choose while a round is armed (its left half is
    // the way out) or while the chat is held.
    menuInert: p.armed || p.blocked || recording || !!wait,
    rec: recording
      ? {
          ...recFace,
          // Named for the page at rest; the recorder's own names after.
          label: recFace.seat.label,
          title: recFace.seat.title,
        }
      : null,
  };
}

function RecFace({ face, onStop }: { face: NonNullable<ReturnType<typeof pageToolsFace>["rec"]>; onStop: () => void }) {
  return (
    <button
      type="button"
      className={"ws-tools-btn ws-tools-rec" + (face.live ? " is-live" : "")}
      aria-label={face.label}
      title={face.title}
      aria-pressed={face.live ? "true" : "false"}
      aria-disabled={!face.live ? "true" : "false"}
      disabled={!face.live}
      onClick={face.live ? onStop : undefined}
    >
      {face.live ? (
        <Square size={11} strokeWidth={0} fill="currentColor" aria-hidden="true" />
      ) : (
        <Mic size={14} strokeWidth={2} aria-hidden="true" />
      )}
      {/* The clock is not a word: it stays when the words fold. */}
      <span className="ws-tools-status">{face.status || (face.live ? "" : "Annotate")}</span>
    </button>
  );
}

export function PageTools(props: PageToolsProps) {
  const { show } = props;
  if (!show) return null;
  const f = pageToolsFace(props);
  if (show === "paused") {
    const voice = !!f.rec;
    return (
      <div className="ws-tools" data-show="paused">
        <span
          className="ws-tools-warn"
          role="status"
          title={
            voice
              ? "Marking is paused (the recording keeps running) — it continues on a tab that can be commented on"
              : "Commenting is paused — it continues on a tab that can be commented on"
          }
        >
          {voice ? <Mic size={13} strokeWidth={2} aria-hidden="true" /> : <TriangleAlert size={13} strokeWidth={2} aria-hidden="true" />}
          <span className="ws-tools-word">Can't comment on this page</span>
        </span>
        {f.rec ? <RecFace face={f.rec} onStop={props.onStopVoice} /> : null}
      </div>
    );
  }
  return (
    <div className="ws-tools" data-show="tools">
      <button
        type="button"
        className={"ws-tools-btn" + (props.capturing ? " is-busy" : "")}
        aria-label={f.camera.label}
        title={f.camera.title}
        aria-disabled={f.camera.inert ? "true" : "false"}
        aria-busy={props.capturing ? "true" : "false"}
        disabled={f.camera.disabled}
        onClick={props.onScreenshot}
      >
        <Camera size={14} strokeWidth={2} aria-hidden="true" />
        <span className="ws-tools-word">{f.camera.word}</span>
      </button>
      {f.rec ? (
        <RecFace face={f.rec} onStop={props.onStopVoice} />
      ) : (
        <div className={"ws-tools-split" + (f.comment.on ? " is-on" : "")}>
          <button
            type="button"
            className="ws-tools-btn ws-tools-main"
            aria-label={f.comment.label}
            title={f.comment.title}
            aria-pressed={f.comment.on ? "true" : "false"}
            aria-disabled={f.comment.inert ? "true" : "false"}
            disabled={f.comment.inert}
            onClick={props.onComment}
          >
            <MessageSquare size={14} strokeWidth={2} aria-hidden="true" />
            <span className="ws-tools-word">{f.comment.word}</span>
          </button>
          <DropdownMenu>
            <DropdownMenuTrigger
              disabled={f.menuInert}
              render={
                <button
                  type="button"
                  className="ws-tools-btn ws-tools-more"
                  aria-label={"More ways to annotate " + (props.pageName || "this page")}
                  title="Comment or annotate by voice"
                />
              }
            >
              <ChevronDown size={13} strokeWidth={2} aria-hidden="true" />
            </DropdownMenuTrigger>
            <DropdownMenuContent side="bottom" align="end" sideOffset={4} aria-label="Annotate" className="ws-newmenu w-auto">
              <DropdownMenuItem className="ws-newmenu-item" title={f.comment.title} onClick={props.onComment}>
                <span className="ws-newtab-ico" aria-hidden="true">
                  <MessageSquare size={14} strokeWidth={2} />
                </span>
                <span className="ws-newmenu-name">Comment</span>
              </DropdownMenuItem>
              {f.voice.shown ? (
                <DropdownMenuItem
                  className="ws-newmenu-item"
                  title={f.voice.title}
                  disabled={f.voice.inert}
                  onClick={props.onVoice}
                >
                  <span className="ws-newtab-ico" aria-hidden="true">
                    <Mic size={14} strokeWidth={2} />
                  </span>
                  <span className="ws-newmenu-name">Annotate by voice</span>
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}
    </div>
  );
}

export default PageTools;
