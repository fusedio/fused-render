// THE WAY OUT OF A RED CHAT, DIRECTLY ABOVE ITS COMPOSER (D1668 tasks, D1669
// bots; owner, 2026-12-14: "bots in red >> have retry & ignore when bot is
// red. task in red >> have retry or mark as archive when task is red"). The
// left bar's inbox keeps a broken task or bot until that state ends, read or
// not; this is where the reader ends it, in the chat they opened it into.
//
// ONE BANNER FOR BOTH (the task chat's ClaudeChat and the Bots page's
// Composer, in every host of each): one plain line and its buttons. A press
// shows progress on its own button and holds both until it lands; a refusal
// is said here, in the banner; once it lands the banner is gone until the
// state it was about changes (`stamp`), so a feed that has not caught up yet
// cannot draw it back for a beat. It never takes focus: it is read, then
// pressed or not.
import { useEffect, useState } from "react";
import "./stuck-banner.css";

/** A press the server answered without the state having moved (the bot is
 *  still tearing its task down): the banner stays, and this message is said
 *  as it is, without the "did not go through:" lead-in. */
export class StuckNotLanded extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StuckNotLanded";
  }
}

export interface StuckAction {
  /** The button's word ("Retry"). */
  label: string;
  /** Its word while the press is in flight ("Retrying…"). */
  busyLabel: string;
  /** What it says it does, on hover. */
  title?: string;
  /** The press. Throws on a refusal; its message is shown. Throws
   *  StuckNotLanded when the answer came back but the state did not move. */
  run: () => Promise<unknown>;
}

export interface StuckBannerProps {
  /** What happened, in one plain line. Long text wraps to two lines and the
   *  whole of it is the hint. */
  line: string;
  /** What the buttons do, on a second, quieter line (a limited task's
   *  "Retry now continues it sooner…", D1695). Omitted: one line. */
  detail?: string;
  actions: StuckAction[];
  /** The state this banner is about (a status and its time): a landed press
   *  hides the banner until this changes. */
  stamp: string;
}

export function StuckBanner({ line, detail, actions, stamp }: StuckBannerProps) {
  const [busy, setBusy] = useState<number | null>(null);
  const [failed, setFailed] = useState("");
  const [landedOn, setLandedOn] = useState<string | null>(null);
  // A new state is a new banner: what the last one said no longer applies.
  useEffect(() => {
    setFailed("");
  }, [stamp]);
  if (landedOn === stamp || actions.length === 0) return null;
  const press = async (i: number) => {
    if (busy !== null) return;
    setBusy(i);
    setFailed("");
    try {
      await actions[i].run();
      setLandedOn(stamp);
    } catch (e) {
      setFailed(
        e instanceof StuckNotLanded
          ? e.message
          : `${actions[i].label} did not go through: ${(e as Error)?.message || String(e)}`,
      );
    } finally {
      setBusy(null);
    }
  };
  const said = failed || line;
  return (
    <div className={"stuck-banner" + (detail ? " has-detail" : "")} role="status" data-stuck-banner="">
      <span className={"stuck-banner-line" + (failed ? " is-failed" : "")} title={said}>
        {said}
      </span>
      <span className="stuck-banner-actions">
        {actions.map((a, i) => (
          <button
            key={a.label}
            type="button"
            className="stuck-banner-btn"
            title={a.title}
            disabled={busy !== null}
            aria-busy={busy === i || undefined}
            onClick={() => void press(i)}
          >
            {busy === i ? a.busyLabel : a.label}
          </button>
        ))}
      </span>
      {detail && !failed ? (
        <span className="stuck-banner-detail" title={detail}>
          {detail}
        </span>
      ) : null}
    </div>
  );
}
