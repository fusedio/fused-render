// CLAUDE IS LISTENING, LIVE (D1786 / SPEC BT-26): the panel's small view while
// a tab of this window listens, directly above the composer (it replaces the
// old "Claude is listening to <site>" row at the panel's foot). Open, it
// shows who is heard right now — a level for "Others" and one for "You", so
// a dead side shows at once — the last lines (words still being heard in a
// lighter tone), the time, Stop, and one plain line when the others have not
// been heard for the first 20 s. Folded, it is one line: dot · Listening ·
// 12:03 · the last words. Its states: starting (with what it waits for, e.g.
// the speech model downloading), listening, not hearing the others, can't
// listen (with the reason; Dismiss), stopped (a moment, then gone).
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import {
  callNotesLine,
  captionsLine,
  clearCallNotes,
  detailsLine,
  elapsedText,
  lastLine,
  notHearingLine,
  useCallNotes,
  useListenLive,
  type CallNotes,
  type ListenLive as Live,
} from "./listen-live";
import { agentLabel, defaultBackend, useAgentBackends } from "@platform/lib/agent-backends";
import { mutateJson, summariseCallNow } from "@platform/lib/api";
import { useCallLive } from "@apps/claude/ui/call-live-store";
import { mentionLine, type CallLive } from "@apps/claude/ui/call-questions-lib";

export interface PanelListen {
  view: string;
  site: string;
  state: "starting" | "listening" | "error";
  detail: string | null;
}

const STOPPED_MS = 2500;

function Level({ who, level, note, speaker }: { who: string; level: number; note: string | null; speaker?: string | null }) {
  // Quiet is a flat empty track; a note ("muted", "off") replaces it. The
  // page's current speaker sits beside "Others" (D1787).
  const live = level >= 0.15;
  return (
    <span className={"listen-live-level" + (live ? " is-live" : "")} aria-label={`${who}${speaker ? ` (${speaker})` : ""}: ${note ?? (live ? "heard now" : "quiet")}`}>
      <span className="listen-live-who">
        {who}
        {speaker ? <span className="listen-live-speaker"> · {speaker}</span> : null}
      </span>
      {note ? (
        <span className="listen-live-note">{note}</span>
      ) : (
        <span className="listen-live-track" aria-hidden="true">
          <span className="listen-live-fill" style={{ transform: `scaleX(${Math.max(0.04, level)})` }} />
        </span>
      )}
    </span>
  );
}

export function ListenLive({ mark, onStop, onOpenNotes }: { mark: PanelListen | null; onStop: () => void; onOpenNotes?: (path: string) => void }) {
  // Named by the default agent, as the composer is (D1814).
  useAgentBackends();
  const agent = agentLabel(defaultBackend());
  // AFTER THE CALL (D1792): its notes' line, once listening is off.
  const ended = useCallNotes();
  useEffect(() => {
    if (mark) clearCallNotes();
  }, [mark?.view]);
  // Stopped: the last mark stays a moment with "Stopped", then the view goes.
  const last = useRef<PanelListen | null>(null);
  const [stopped, setStopped] = useState(false);
  useEffect(() => {
    if (mark) {
      last.current = mark;
      setStopped(false);
      return;
    }
    if (!last.current || last.current.state === "error") {
      last.current = null;
      return;
    }
    setStopped(true);
    const t = window.setTimeout(() => {
      last.current = null;
      setStopped(false);
    }, STOPPED_MS);
    return () => window.clearTimeout(t);
  }, [mark]);
  const shown = mark ?? (stopped ? last.current : null);
  const pic = useListenLive(mark ? mark.view : null);
  // The quiet extras (D1800): a mention of the person, what is on screen, how
  // eager the call's answers are.
  const extras = useCallLive(mark ? mark.site : null);
  // Every new listen opens unfolded (the chat's "sit in on this call" shows
  // it at once); a fold lasts for that listen only.
  const [folded, setFolded] = useState(false);
  const viewKey = mark ? mark.view : null;
  useEffect(() => {
    if (viewKey) setFolded(false);
  }, [viewKey]);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!mark || mark.state !== "listening") return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [mark]);
  if (!mark && ended) return <CallEnded notes={ended} onOpenNotes={onOpenNotes} />;
  if (!shown) return null;
  const toggle = () => setFolded((f) => !f);
  const state = !mark ? "stopped" : mark.state;
  const listening = state === "listening";
  const hint = notHearingLine(pic, listening, now);
  const usingCaptions = captionsLine(pic, listening);
  const time = pic && listening ? elapsedText(pic.since, now) : null;
  const newest = lastLine(pic);
  let title: ReactNode;
  if (state === "stopped") title = "Stopped listening";
  else if (state === "error") title = <>Can’t listen{mark?.detail ? <span className="listen-live-sub"> · {mark.detail}</span> : null}</>;
  else if (state === "starting") title = <>Starting to listen…{mark?.detail ? <span className="listen-live-sub"> · {mark.detail}</span> : null}</>;
  else if (folded)
    title = (
      <>
        Listening{time ? <span className="listen-live-time"> · {time}</span> : null}
        {hint ? <span className="listen-live-sub is-warn"> · Not hearing the others</span> : newest ? <span className={"listen-live-sub" + (newest.final ? "" : " is-partial")}> · {newest.text}</span> : null}
      </>
    );
  else
    title = (
      <>
        Listening to <b>{shown.site}</b>
        {time ? <span className="listen-live-time"> · {time}</span> : null}
      </>
    );
  const open = listening && !folded;
  const youNote = pic && !pic.youOn ? "off" : pic?.youMuted ? "muted" : null;
  return (
    <section
      className={"listen-live is-" + state + (open ? " is-open" : "") + (hint ? " is-quiet-others" : "")}
      role="region"
      aria-label={`${agent} is listening to this call`}
      aria-live="polite"
    >
      <div className="listen-live-head">
        <span className="listen-live-dot" aria-hidden="true" />
        {listening ? (
          <button type="button" className="listen-live-title" aria-expanded={open} onClick={toggle} data-hint={open ? "Fold to one line" : `Show what ${agent} hears`}>
            <span className="listen-live-words">{title}</span>
            {open ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
          </button>
        ) : (
          <span className="listen-live-title is-static" data-hint={state === "error" ? mark?.detail ?? undefined : undefined}>
            <span className="listen-live-words">{title}</span>
          </span>
        )}
        {state !== "stopped" && (
          <button type="button" className="btn btn-secondary listen-live-stop" onClick={onStop}>
            {state === "error" ? "Dismiss" : "Stop"}
          </button>
        )}
      </div>
      {open && (
        <div className="listen-live-body">
          <div className="listen-live-levels">
            <Level who="Others" level={pic?.others ?? 0} note={null} speaker={pic?.speaking ?? null} />
            <Level who="You" level={pic?.you ?? 0} note={youNote} />
          </div>
          <Lines pic={pic} />
          {hint && <p className="listen-live-hint">{hint}</p>}
          {extras && mentionLine(extras.live) ? <p className="listen-live-hint is-quiet listen-live-mention">{mentionLine(extras.live)}</p> : null}
          {extras?.live.screen ? <p className="listen-live-hint is-quiet listen-live-screen">On screen: {extras.live.screen.title}</p> : null}
          {(pic && (hint || pic.diag.voices > 0)) || extras ? (
            // The capture's few facts, folded (D1787): what to tell support;
            // how eager this call's answers are (D1800); how many voices
            // this call can name (D1798).
            <details className="listen-live-details">
              <summary>Details</summary>
              {extras ? <Sensitivity site={extras.site} level={extras.live.sensitivity} /> : null}
              {pic && (hint || pic.diag.voices > 0) ? <p>{detailsLine(pic)}</p> : null}
            </details>
          ) : null}
          {usingCaptions && !hint && <p className="listen-live-hint is-quiet">{usingCaptions}</p>}
          {mark?.detail && !hint && !usingCaptions && <p className="listen-live-hint is-quiet">{mark.detail}</p>}
        </div>
      )}
    </section>
  );
}

const LEVELS: { key: CallLive["sensitivity"]; label: string; hint: string }[] = [
  { key: "quiet", label: "Quiet", hint: "Only questions clearly for you" },
  { key: "normal", label: "Normal", hint: "Questions you could answer" },
  { key: "everything", label: "Everything", hint: "Every question on the call" },
];

/** Quiet / Normal / Everything for this call (D1800): which questions get a block. */
function Sensitivity({ site, level }: { site: string; level: CallLive["sensitivity"] }) {
  // Pressed here before the next poll says so.
  const [picked, setPicked] = useState<CallLive["sensitivity"] | null>(null);
  useEffect(() => setPicked(null), [level]);
  const on = picked ?? level;
  const pick = (k: CallLive["sensitivity"]) => {
    setPicked(k);
    void mutateJson("POST", "/api/browser/call-questions/sensitivity", { site, level: k }).catch(() => setPicked(null));
  };
  return (
    <div className="listen-live-sens" role="radiogroup" aria-label="Questions to answer on this call">
      <span className="listen-live-sens-label">Answer</span>
      {LEVELS.map((l) => (
        <button key={l.key} type="button" role="radio" aria-checked={on === l.key} className={"listen-live-sens-opt" + (on === l.key ? " is-on" : "")} data-hint={l.hint} onClick={() => pick(l.key)}>
          {l.label}
        </button>
      ))}
    </div>
  );
}

function Lines({ pic }: { pic: Live | null }) {
  if (!pic || !pic.lines.length) return <p className="listen-live-empty">Waiting for someone to speak…</p>;
  return (
    <ol className="listen-live-lines">
      {pic.lines.map((l, i) => (
        <li key={i} className={l.final ? "" : "is-partial"}>
          <span className="listen-live-line-who">{l.speaker ?? l.who}</span>
          <span className="listen-live-line-text">{l.text}</span>
        </li>
      ))}
    </ol>
  );
}

/** The live view's last state (D1792): "Call ended · Writing notes…", then
 *  "Notes saved" with Open notes, or "Summary pending" with Summarise now. */
function CallEnded({ notes, onOpenNotes }: { notes: CallNotes; onOpenNotes?: (path: string) => void }) {
  const [asking, setAsking] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setAsking(false);
    setFailed(false);
  }, [notes.state, notes.path]);
  const summarise = () => {
    setAsking(true);
    setFailed(false);
    summariseCallNow(notes.path).then(
      () => undefined,
      () => {
        setAsking(false);
        setFailed(true);
      },
    );
  };
  const busy = notes.state === "summarising" || asking;
  return (
    <section className={"listen-live is-ended is-" + notes.state} role="region" aria-label="The call ended" aria-live="polite">
      <div className="listen-live-head">
        <span className="listen-live-dot" aria-hidden="true" />
        <span className="listen-live-title is-static">
          <span className="listen-live-words">
            Call ended
            <span className={"listen-live-sub" + (notes.state === "pending" ? " is-warn" : "")}> · {asking && notes.state === "pending" ? "Writing notes…" : callNotesLine(notes.state)}</span>
            {failed ? <span className="listen-live-sub is-warn"> · Could not start; try again</span> : null}
          </span>
        </span>
        {notes.state === "pending" ? (
          <button type="button" className="btn btn-secondary listen-live-stop" disabled={busy} onClick={summarise}>
            Summarise now
          </button>
        ) : null}
        {notes.transcript && onOpenNotes && !busy ? (
          <button type="button" className="btn btn-secondary listen-live-stop" onClick={() => onOpenNotes(notes.transcript)}>
            Transcript
          </button>
        ) : null}
        {notes.path && onOpenNotes && !busy ? (
          <button type="button" className="btn btn-secondary listen-live-stop" onClick={() => onOpenNotes(notes.path)}>
            Open notes
          </button>
        ) : null}
        <button type="button" className="listen-live-x" aria-label="Dismiss" data-hint="Dismiss" onClick={clearCallNotes}>
          <X size={12} strokeWidth={2} aria-hidden="true" />
        </button>
      </div>
    </section>
  );
}
