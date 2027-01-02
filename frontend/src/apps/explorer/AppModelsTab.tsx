// The app page's Models tab: the same rows as the first-open dialog, in change
// mode. Each declared capability shows the current pick (or the author's
// default); Change lists already-downloaded models of that kind plus the
// default; an undownloaded default has its own Download; Save writes the picks
// (picking the default removes that substitution). The picks apply to the
// app's `model: "auto"` calls only.
import { useCallback, useEffect, useState } from "react";
import { StatusCallout } from "@platform/ui/appstore";
import {
  acceptAppModels,
  downloadAiModel,
  fetchAppModelOverview,
  type AppModelOverview,
  type AppModelRow,
} from "@platform/lib/api";
import { AppModelChooser } from "./AppModelChooser";
import { hasUnsavedPicks, substitutionsOf } from "./appModelGateLogic";

const POLL_MS = 1500;

export function AppModelsTab({ dir, pollMs = POLL_MS }: { dir: string; pollMs?: number }) {
  const [overview, setOverview] = useState<AppModelOverview | null>(null);
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [downloading, setDownloading] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  const load = useCallback(
    async (keepChoices: boolean) => {
      const ov = await fetchAppModelOverview(dir);
      setOverview(ov);
      if (!keepChoices && ov.rows) setChoices(Object.fromEntries(ov.rows.map((r) => [r.capability, r.choice])));
      return ov;
    },
    [dir],
  );

  useEffect(() => {
    let alive = true;
    setLoadFailed(false);
    load(false).catch(() => alive && setLoadFailed(true));
    return () => {
      alive = false;
    };
  }, [load]);

  // While a default downloads, re-read until its weights are on disk.
  const busyCaps = Object.keys(downloading).filter((c) => downloading[c]);
  useEffect(() => {
    if (busyCaps.length === 0) return;
    const id = setInterval(() => {
      load(true).then(
        (ov) => {
          const done = busyCaps.filter((c) => ov.rows?.find((r) => r.capability === c)?.downloaded);
          if (done.length) setDownloading((d) => ({ ...d, ...Object.fromEntries(done.map((c) => [c, false])) }));
        },
        () => {},
      );
    }, pollMs);
    return () => clearInterval(id);
  }, [busyCaps.join("|"), load, pollMs]);

  const onDownload = async (row: AppModelRow) => {
    setError(null);
    setDownloading((d) => ({ ...d, [row.capability]: true }));
    try {
      await downloadAiModel(row.model, row.capability);
    } catch (e) {
      setDownloading((d) => ({ ...d, [row.capability]: false }));
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const save = async () => {
    if (!overview?.rows) return;
    setSaving(true);
    setError(null);
    try {
      await acceptAppModels(dir, substitutionsOf(overview.rows, choices));
      await load(false);
      setSaved(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  if (loadFailed) return <StatusCallout tone="warn" title="Could not read this app's AI models." />;
  if (!overview) return null;
  if (!overview.declares || !overview.rows?.length) return <p className="mp-sheet-lede">This app declares no AI models.</p>;
  const rows = overview.rows;
  const dirty = hasUnsavedPicks(rows, choices);

  return (
    <div className="am-tab">
      <p className="mp-sheet-lede">
        The models {overview.appName ?? "this app"} uses. Your pick applies to the app&apos;s <code>model: &quot;auto&quot;</code>{" "}
        calls; calls that name a model keep using it.
      </p>
      <AppModelChooser
        rows={rows}
        choices={choices}
        manage
        downloading={downloading}
        onDownload={(r) => void onDownload(r)}
        onPick={(capability, id) => {
          setSaved(false);
          setChoices((c) => ({ ...c, [capability]: id }));
        }}
      />
      {error && <StatusCallout tone="warn" className="am-callout" title={error} />}
      <div className="am-tab-actions">
        {saved && !dirty && <span className="am-footer-hint">Saved</span>}
        <button type="button" className="btn btn-primary" onClick={() => void save()} disabled={!dirty || saving}>
          Save
        </button>
      </div>
    </div>
  );
}
