// The line under a tool chip that auto mode's classifier refused: why, the same
// risk read a permission card carries (severity pill, one-sentence summary), and
// the one button that lets this exact call run. A refusal never reaches the
// approve tool, so there is no card to answer — this is the whole of the user's
// say. Allowing sends the retry itself; the button says so until the turn ends.
import { useEffect, useState } from "react";

import { severityLabel } from "@platform/lib/risk";
import { cn } from "@platform/lib/utils";

import type { ToolSegment } from "../protocol/types";
import { useAllowDenied, useChatBusy, useDeniedRisk, type DeniedRead } from "./allowDeniedContext";

export function DeniedLine({ seg }: { seg: ToolSegment }) {
  const allow = useAllowDenied();
  const watch = useDeniedRisk();
  const busy = useChatBusy();
  const [posting, setPosting] = useState(false);
  const [failed, setFailed] = useState("");
  const [read, setRead] = useState<DeniedRead | null>(null);
  const denied = seg.denied;
  const id = denied ? seg.id : "";
  // Lazily, when the line renders: the read starts here and not before.
  useEffect(() => {
    setRead(null);
    if (!watch || !id) return;
    return watch(id, setRead);
  }, [watch, id]);
  if (!denied) return null;
  const allowed = !!denied.allowed;
  const click = () => {
    setPosting(true);
    setFailed("");
    allow!(seg.id)
      .catch((err: unknown) => setFailed(err instanceof Error ? err.message : "Could not allow that."))
      .finally(() => setPosting(false));
  };
  const label = severityLabel(read?.severity);
  const why = (read?.summary || "").trim();
  return (
    <div className="chip-denied">
      <span className="chip-denied-why">
        Blocked by auto mode{denied.reason ? <> · {denied.reason}</> : null}
      </span>
      {label || why ? (
        <span className="chip-denied-risk">
          {label ? <span className={cn("gate-pill", read?.severity)}>{label}</span> : null}
          {why ? <span className="gate-sum">{why}</span> : null}
        </span>
      ) : null}
      {(allow || allowed) && seg.id ? (
        <button
          type="button"
          className="chip-denied-btn"
          disabled={allowed || posting}
          onClick={click}
        >
          {allowed ? (busy ? "Allowed · retrying" : "Allowed") : posting ? "Allowing…" : "Allow"}
        </button>
      ) : null}
      {failed ? (
        <span className="chip-denied-err" role="alert">
          {failed}
        </span>
      ) : null}
    </div>
  );
}
