// Settings › General › Windows & updates › Roll back: go back to one of the
// three releases below the running one (fused_render/update/rollback.py).
// Closed by default. Opened, it is a short release line: the running version
// on top, the releases below it on one rail, and a red cut across the rail
// where a data change landed. Each release carries its own Roll back; one
// below a cut asks first, because it may not read what the change rewrote.
// A rollback in flight, or staged and waiting for the restart, shows on its
// own row.
import { useEffect, useState } from "react";
import { AlertTriangle, ChevronDown, Loader2 } from "lucide-react";
import {
  getRollbackOptions,
  resumeUpdates,
  startRollback,
  type RollbackOption,
  type RollbackOptions,
} from "@platform/lib/api";
import { pokeUpdateStatus, setUpdateStatus, useUpdateStatus } from "@platform/lib/update-status";
import { requestRestart } from "@platform/lib/restart-store";
import { Button } from "@platform/shadcn/ui/button";
import { ErrorBanner } from "@platform/ui/ErrorBanner";
import { Modal } from "@platform/ui/modal/Modal";
import { cn } from "@platform/lib/utils";
import { SettingRow } from "./SettingRow";

/** The changes that landed between `newer` and `older`. */
function landedBetween(newer: string[], older: string[]): string[] {
  return older.filter((title) => !newer.includes(title));
}

/** "Today", "Yesterday", "3 days ago", else "Dec 8". `iso` is a date-only
 *  string, read as a local date (never through Date's UTC parse). */
function releasedOn(iso: string | null): string {
  if (!iso) return "";
  const [y, m, d] = iso.split("-").map(Number);
  if (!y || !m || !d) return iso;
  const day = new Date(y, m - 1, d);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const days = Math.round((today.getTime() - day.getTime()) / 86_400_000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return `${days} days ago`;
  return day.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function RollbackControl() {
  const status = useUpdateStatus();
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<RollbackOptions | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<RollbackOption | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoadError(null);
    getRollbackOptions()
      .then((r) => {
        if (!cancelled) setList(r);
      })
      .catch(() => {
        if (!cancelled) setLoadError("Couldn't load earlier releases.");
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const staged = status?.rollback ?? null;
  const installing = !!staged && status?.state === "installing";
  const ready = !!staged && status?.state === "installed";
  const hold = status?.hold ?? null;
  const locked = !!staged || status?.state === "installing";
  const fraction =
    installing && status?.progress != null && status.progress_total
      ? Math.min(1, status.progress / status.progress_total)
      : null;

  const go = async (version: string) => {
    setBusy(true);
    try {
      setUpdateStatus(await startRollback(version));
    } catch {
      // The poll picks up whatever the server did.
    } finally {
      setBusy(false);
      setConfirm(null);
      pokeUpdateStatus();
    }
  };

  const resume = async () => {
    setBusy(true);
    try {
      setUpdateStatus(await resumeUpdates());
    } catch {
      // As above.
    } finally {
      setBusy(false);
      pokeUpdateStatus();
    }
  };

  const statusLine = ready
    ? `v${staged} is ready. Restart to roll back.`
    : installing
      ? `Downloading v${staged}…`
      : hold
        ? `Updates paused up to v${hold}.`
        : null;

  const options = list?.options ?? [];

  return (
    <SettingRow
      id="rollback"
      status={statusLine}
      control={
        <div className="flex items-center gap-1.5">
          {ready && (
            <Button size="sm" onClick={() => requestRestart()}>
              Restart now
            </Button>
          )}
          {hold && !staged && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void resume()}>
              Resume updates
            </Button>
          )}
          <Button
            size="icon-sm"
            variant="ghost"
            className="aria-expanded:bg-transparent"
            aria-expanded={open}
            aria-controls="rollback-line"
            aria-label={open ? "Hide earlier releases" : "Show earlier releases"}
            onClick={() => setOpen((o) => !o)}
          >
            <ChevronDown className={cn("transition-transform duration-150", open && "rotate-180")} aria-hidden />
          </Button>
        </div>
      }
    >
      {open && (
        <div id="rollback-line" className="rb">
          {status?.rollback_error && <ErrorBanner>{status.rollback_error}</ErrorBanner>}
          {loadError || list?.error ? (
            <p className="rb-note" role="alert">
              {loadError || list?.error}
            </p>
          ) : list === null ? (
            <p className="rb-note">
              <Loader2 className="update-card-spin mr-1.5 inline size-3.5 align-[-2px]" aria-hidden />
              Looking for earlier releases…
            </p>
          ) : !list.supported ? (
            <p className="rb-note">This build can&rsquo;t roll itself back.</p>
          ) : options.length === 0 ? (
            <p className="rb-note">No earlier releases yet.</p>
          ) : (
            <ol className="rb-line" aria-label="Releases">
              <li className="rb-item rb-now">
                <span className="rb-dot" aria-hidden />
                <span className="rb-version">v{list.running}</span>
                <span className="rb-when">Running now</span>
              </li>
              {options.map((o, i) => {
                const landed = landedBetween(i === 0 ? [] : options[i - 1].crossed, o.crossed);
                const isStaged = staged === o.version;
                return [
                  ...landed.map((title) => (
                    <li key={`cut-${title}`} className="rb-cut">
                      <span className="rb-cut-mark" aria-hidden />
                      <span>{title}</span>
                    </li>
                  )),
                  <li
                    key={o.version}
                    className={cn("rb-item", isStaged && "is-staged", o.crossed.length > 0 && "is-across")}
                  >
                    <span className="rb-dot" aria-hidden />
                    <span className="rb-version">v{o.version}</span>
                    <span className="rb-when">{releasedOn(o.date)}</span>
                    {o.notes && (
                      <a className="rb-notes" href={o.notes} target="_blank" rel="noreferrer">
                        Notes
                      </a>
                    )}
                    <span className="rb-act">
                      {isStaged && installing ? (
                        <span
                          className="rb-progress"
                          role="progressbar"
                          aria-label={`Downloading v${o.version}`}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={fraction != null ? Math.round(fraction * 100) : undefined}
                        >
                          <span style={{ width: `${Math.round((fraction ?? 0.08) * 100)}%` }} />
                        </span>
                      ) : isStaged && ready ? (
                        <span className="rb-ready">Ready</span>
                      ) : (
                        !locked && (
                          <Button
                            size="sm"
                            variant="outline"
                            className="rb-btn"
                            disabled={busy}
                            onClick={() => (o.crossed.length > 0 ? setConfirm(o) : void go(o.version))}
                          >
                            {o.crossed.length > 0 && <AlertTriangle className="rb-warn-icon" aria-hidden />}
                            Roll back
                          </Button>
                        )
                      )}
                    </span>
                  </li>,
                ];
              })}
            </ol>
          )}
        </div>
      )}
      {confirm && (
        <Modal
          title={`Roll back to v${confirm.version}?`}
          busy={busy}
          onClose={() => setConfirm(null)}
          width={400}
          footer={
            <>
              <button type="button" className="btn btn-danger" disabled={busy} onClick={() => void go(confirm.version)}>
                Roll back anyway
              </button>
              <button type="button" className="btn btn-primary" disabled={busy} onClick={() => setConfirm(null)}>
                Keep v{list?.running ?? "current"}
              </button>
            </>
          }
        >
          <p className="rb-modal-lead">
            v{confirm.version} came out before {confirm.crossed.length === 1 ? "this change" : "these changes"}, so
            parts of the app may not work in it.
          </p>
          <ul className="rb-modal-cuts">
            {confirm.crossed.map((title) => (
              <li key={title}>{title}</li>
            ))}
          </ul>
        </Modal>
      )}
    </SettingRow>
  );
}
