// The list of an app's declared AI models, each with its current pick and a
// Change control. Shared by the first-open dialog (AppModelGate) and the app
// page's Models tab, so the two cannot drift. Pure presentation: the caller
// owns `choices` (capability -> model id) and what Save / Download do.
import { useState, type ReactNode } from "react";
import { Cloud, Cpu, Download, Sparkles } from "lucide-react";
import type { AppModelRow } from "@platform/lib/api";
import { chosenRow, rowDetail, rowValue } from "./appModelGateLogic";

export function glyphOf(row: AppModelRow) {
  if (row.provider === "cloud") return <Cloud size={15} aria-hidden="true" />;
  if (row.provider === "apple") return <Sparkles size={15} aria-hidden="true" />;
  return <Cpu size={15} aria-hidden="true" />;
}

export function ModelRow({ row, detail, value }: { row: AppModelRow; detail: ReactNode; value?: ReactNode }) {
  const ok = row.provider !== "cloud" && row.downloaded;
  return (
    <li className={"as-trust-item " + (ok ? "is-ok" : "is-default")}>
      <span className="as-trust-glyph" aria-hidden="true">
        {glyphOf(row)}
      </span>
      <span className="as-trust-copy">
        <span className="as-trust-title">{row.label}</span>
        <span className="as-trust-detail">{detail}</span>
      </span>
      {value ?? <span className="am-row-value">{rowValue(row)}</span>}
    </li>
  );
}

export function ChangeLink({
  row,
  choice,
  onPick,
}: {
  row: AppModelRow;
  choice: string;
  onPick: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  if (!open) {
    return (
      <>
        {" · "}
        <button type="button" className="am-change" onClick={() => setOpen(true)}>
          Change
        </button>
      </>
    );
  }
  return (
    <>
      {" · "}
      <select
        className="am-select"
        aria-label={`Model for ${row.use}`}
        value={choice}
        onChange={(e) => {
          onPick(e.target.value);
          setOpen(false);
        }}
      >
        <option value={row.model}>{row.label}</option>
        {row.candidates.map((c) => (
          <option key={c.id} value={c.id}>
            {c.label}
          </option>
        ))}
      </select>
    </>
  );
}

/** `manage` is the Models tab's variant: the row says whether it is on the
 *  author's default or the user's own pick, and an undownloaded default gets
 *  its own Download button (`onDownload`, `downloading` while it runs). */
export function AppModelChooser({
  rows,
  choices,
  onPick,
  manage,
  onDownload,
  downloading,
}: {
  rows: AppModelRow[];
  choices: Record<string, string>;
  onPick: (capability: string, id: string) => void;
  manage?: boolean;
  onDownload?: (row: AppModelRow) => void;
  downloading?: Record<string, boolean>;
}) {
  return (
    <ul className="as-trust-list">
      {rows.map((row) => {
        const pick = chosenRow(row, choices[row.capability] ?? row.model);
        const isDefault = pick.id === row.model;
        const shown = { ...row, label: pick.label, sizeGb: pick.sizeGb, downloaded: row.downloaded || !isDefault };
        const needsDownload = manage && isDefault && !row.downloaded && row.provider === "local";
        return (
          <ModelRow
            key={row.capability}
            row={shown}
            value={
              needsDownload ? (
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => onDownload?.(row)}
                  disabled={!!downloading?.[row.capability]}
                >
                  <Download size={14} strokeWidth={2.2} aria-hidden="true" />
                  {downloading?.[row.capability] ? "Downloading" : "Download"}
                </button>
              ) : undefined
            }
            detail={
              <>
                {rowDetail(row)}
                {manage && (isDefault ? ` · Default: ${row.label}` : ` · Your pick (default: ${row.label})`)}
                {(row.candidates.length > 0 || (manage && !isDefault)) && (
                  <ChangeLink row={row} choice={pick.id} onPick={(id) => onPick(row.capability, id)} />
                )}
              </>
            }
          />
        );
      })}
    </ul>
  );
}
