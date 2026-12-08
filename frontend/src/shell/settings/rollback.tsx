// Settings › General › Windows & updates › Roll back: go back to one of the
// three releases below the running one (fused_render/update/rollback.py).
// Closed by default: one line until someone opens it. A red rule between two
// releases marks a data change that landed there; picking a release below
// one asks first, because that release may not read what the change rewrote.
import { useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";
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

/** The changes that landed between `newer` and `older`: what `older`
 *  crosses that `newer` does not. */
function landedBetween(newer: string[], older: string[]): string[] {
  return older.filter((title) => !newer.includes(title));
}

export function RollbackControl() {
  const status = useUpdateStatus();
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<RollbackOptions | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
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
        if (!cancelled) setLoadError("Couldn't load earlier releases. Check your connection and try again.");
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const staged = status?.rollback ?? null;
  const installing = !!staged && status?.state === "installing";
  const ready = !!staged && status?.state === "installed";
  const hold = status?.hold ?? null;
  const updateBusy = status?.state === "installing";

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

  const statusLine = installing
    ? `Downloading v${staged}…`
    : ready
      ? `v${staged} is ready. Restart to roll back.`
      : hold
        ? `Updates are paused up to v${hold}.`
        : null;

  const options = list?.options ?? [];
  const pickedOption = options.find((o) => o.version === picked) ?? null;

  return (
    <SettingRow
      id="rollback"
      status={statusLine}
      control={
        <div className="flex items-center gap-1">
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
            aria-expanded={open}
            aria-controls="rollback-list"
            aria-label={open ? "Hide earlier releases" : "Show earlier releases"}
            onClick={() => setOpen((o) => !o)}
          >
            <ChevronRight className={cn("transition-transform", open && "rotate-90")} aria-hidden />
          </Button>
        </div>
      }
    >
      {open && (
        <div id="rollback-list" className="rollback-list">
          {status?.rollback_error && <ErrorBanner>{status.rollback_error}</ErrorBanner>}
          {loadError || list?.error ? (
            <ErrorBanner>{loadError || list?.error}</ErrorBanner>
          ) : list === null ? (
            <div className="settings-row-status">Loading…</div>
          ) : !list.supported ? (
            <div className="settings-row-status">This build can&rsquo;t roll itself back.</div>
          ) : options.length === 0 ? (
            <div className="settings-row-status">No earlier releases to go back to yet.</div>
          ) : (
            <>
              <div role="radiogroup" aria-label="Release to roll back to">
                {options.map((o, i) => {
                  const landed = landedBetween(i === 0 ? [] : options[i - 1].crossed, o.crossed);
                  return (
                    <div key={o.version}>
                      {landed.map((title) => (
                        <div key={title} className="rollback-barrier">
                          {title}
                        </div>
                      ))}
                      <button
                        type="button"
                        role="radio"
                        aria-checked={picked === o.version}
                        className="rollback-row"
                        disabled={!!staged || updateBusy}
                        onClick={() => setPicked(o.version)}
                      >
                        <b>v{o.version}</b>
                        <span className="rollback-date">{o.date ?? ""}</span>
                        {o.notes && (
                          <a
                            href={o.notes}
                            target="_blank"
                            rel="noreferrer"
                            className="rollback-notes"
                            onClick={(e) => e.stopPropagation()}
                          >
                            Release notes
                          </a>
                        )}
                      </button>
                    </div>
                  );
                })}
              </div>
              <div className="flex justify-end">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!pickedOption || busy || !!staged || updateBusy}
                  onClick={() => {
                    if (!pickedOption) return;
                    if (pickedOption.crossed.length > 0) setConfirm(pickedOption);
                    else void go(pickedOption.version);
                  }}
                >
                  {pickedOption ? `Roll back to v${pickedOption.version}` : "Choose a release"}
                </Button>
              </div>
            </>
          )}
        </div>
      )}
      {confirm && (
        <Modal
          title={`Roll back to v${confirm.version}?`}
          busy={busy}
          onClose={() => setConfirm(null)}
          width={420}
          footer={
            <>
              <button type="button" className="btn btn-danger" disabled={busy} onClick={() => void go(confirm.version)}>
                Roll back anyway
              </button>
              <button type="button" className="btn btn-primary" disabled={busy} onClick={() => setConfirm(null)}>
                Cancel
              </button>
            </>
          }
        >
          <p className="rollback-warn">
            Not recommended. v{confirm.version} is from before {confirm.crossed.length === 1 ? "this change" : "these changes"}:
          </p>
          <ul className="rollback-crossed">
            {confirm.crossed.map((title) => (
              <li key={title}>{title}</li>
            ))}
          </ul>
          <p className="settings-row-status">Features that depend on them may not work in v{confirm.version}.</p>
        </Modal>
      )}
    </SettingRow>
  );
}
