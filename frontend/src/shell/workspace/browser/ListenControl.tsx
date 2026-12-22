// CLAUDE LISTENS TO THIS TAB'S CALL (D1764 / SPEC BT-26). The tab's own
// switch, in its bar: off it is one ghost square (an ear) like the bar's other
// squares; on it is a pill that says what is happening — "Listening", a start
// still waiting ("Starting…", with what it waits for), or the error line with
// its fix — and a press on it turns listening off. The strip's dashed outline
// (`.ws-tab.is-listening`) and the panel's row say the same while it is on.
// Offered only while the `browser_listen_enabled` preference is on.
import { useEffect, useState } from "react";
import { Ear } from "lucide-react";
import { getPrefsShared, onPrefsWrittenElsewhere } from "@platform/lib/api";
import type { ListenMark } from "./browser-lib";

const ICON = { size: 16, strokeWidth: 2, "aria-hidden": true } as const;

/** Is Listen offered (the preference)? One read, then other documents' writes. */
export function useListenOffered(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    let live = true;
    getPrefsShared().then(
      (p) => live && setOn(p.browser_listen?.enabled === true),
      () => undefined,
    );
    const off = onPrefsWrittenElsewhere((p) => setOn(p.browser_listen?.enabled === true));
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
  if (!mark) {
    const label = "Let Claude listen to this call";
    return (
      <button type="button" className="bar-ctl bar-ctl-icon" aria-label={label} data-hint={label} disabled={disabled} onClick={() => onToggle(true)}>
        <Ear {...ICON} />
      </button>
    );
  }
  const stop = mark.state === "error" ? "Dismiss" : "Stop listening";
  return (
    <span className="browser-listen-line" role="status">
      <button
        type="button"
        className={"browser-listen-pill is-" + mark.state}
        aria-label={`${WORDS[mark.state]}. ${stop}`}
        data-hint={stop}
        onClick={() => onToggle(false)}
      >
        <span className="browser-listen-dot" aria-hidden="true" />
        {WORDS[mark.state]}
      </button>
      {mark.detail && (
        <span className="browser-listen-detail" data-hint={mark.detail}>
          {mark.detail}
        </span>
      )}
    </span>
  );
}
