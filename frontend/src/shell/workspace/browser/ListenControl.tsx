// CLAUDE LISTENS TO THIS TAB'S CALL (D1781 / SPEC BT-26). The tab's own
// switch, in its bar: off it is one ghost square (an ear) like the bar's other
// squares; on it is a pill that says what is happening — "Listening", a start
// still waiting ("Starting…", with what it waits for), or the error line with
// its fix — and a press on it turns listening off. The strip's dashed outline
// (`.ws-tab.is-listening`) and the panel's row say the same while it is on.
// Offered only while the Browser switch is on (`listenOffered`, D1801);
// it going off clears every mark at once.
import { useEffect, useState } from "react";
import { Ear } from "lucide-react";
import { agentLabel, defaultBackend, useAgentBackends } from "@platform/lib/agent-backends";
import { getPrefsShared, onPrefsWrittenElsewhere } from "@platform/lib/api";
import { listenOffered, type ListenMark } from "./browser-lib";

const ICON = { size: 16, strokeWidth: 2, "aria-hidden": true } as const;

/** Is Listen offered? One read, then every prefs write (this document's too). */
export function useListenOffered(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    let live = true;
    getPrefsShared().then(
      (p) => live && setOn(listenOffered(p)),
      () => undefined,
    );
    const off = onPrefsWrittenElsewhere((p) => setOn(listenOffered(p)));
    return () => {
      live = false;
      off();
    };
  }, []);
  return on;
}

const WORDS: Record<ListenMark["state"], string> = {
  starting: "Starting…",
  listening: "Listening",
  error: "Can’t listen",
};

export function ListenControl({ mark, disabled, onToggle }: { mark: ListenMark | null; disabled: boolean; onToggle: (on: boolean) => void }) {
  // Named by the default agent, as the composer is (D1814).
  useAgentBackends();
  if (!mark) {
    const label = `Let ${agentLabel(defaultBackend())} listen to this call`;
    return (
      <button type="button" className="bar-ctl bar-ctl-icon" aria-label={label} data-hint={label} disabled={disabled} onClick={() => onToggle(true)}>
        <Ear {...ICON} />
      </button>
    );
  }
  const stop = mark.state === "error" ? "Dismiss" : "Stop listening";
  // The tooltip carries the words and the line too: a narrow bar shows the
  // dot alone (browser-tab.css).
  const hint = [WORDS[mark.state], mark.detail, stop].filter(Boolean).join(" — ");
  return (
    <span className="browser-listen-line" role="status">
      <button
        type="button"
        className={"browser-listen-pill is-" + mark.state}
        aria-label={mark.detail ? `${WORDS[mark.state]}. ${mark.detail}. ${stop}` : `${WORDS[mark.state]}. ${stop}`}
        data-hint={hint}
        onClick={() => onToggle(false)}
      >
        <span className="browser-listen-dot" aria-hidden="true" />
        <span className="browser-listen-word">{WORDS[mark.state]}</span>
      </button>
      {mark.detail && (
        <span className="browser-listen-detail" data-hint={mark.detail}>
          {mark.detail}
        </span>
      )}
    </span>
  );
}
