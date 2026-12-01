// The model pill. Values and labels verbatim (T:11823-11834, 03 §F); the
// change writes the pane param, which is where `curModel()` reads it back
// (T:12185).
import { useMemo } from "react";
import { backendOf, modelTagOf, useAgentBackends } from "@platform/lib/agent-backends";
import { modelDescription } from "@platform/lib/model-vocab";
import { GROUP_LABELS, PILL_ARIA } from "./composer-defaults";
import { PillSelect } from "./PillSelect";

export interface ModelSelectProps {
  /** Whose models to list (docs/COPILOT_BACKEND.md D11) — Claude's when absent. */
  backend?: string;
  value: string;
  onChange(value: string): void;
  disabled?: boolean;
  /** The composer has not resolved this chat's value yet — see `PillSelect`. */
  loading?: boolean;
}

export function ModelSelect({ backend, value, onChange, disabled, loading }: ModelSelectProps) {
  // Subscribed, so the first catalog read and a Preferences switch re-list.
  useAgentBackends();
  const options = useMemo(
    () => {
      const rows = backendOf(backend).models.map((m) => {
        // OpenCode's `fused/…` rows say "local" where a Claude row says
        // what it is for (docs/OPENCODE_BACKEND.md D20).
        const desc = modelDescription(m.id) || modelTagOf(backend, m.id);
        return desc ? { value: m.id, label: m.label, desc } : { value: m.id, label: m.label };
      });
      // A value the catalog does not list — a host-fixed id the dialog kept as
      // its own row (an expert's settings) — is drawn as it is rather than
      // leaving the pill blank; the composer only ever resolves one here when
      // the pair is fixed (`seedLeads`).
      return value && !rows.some((r) => r.value === value) ? [...rows, { value, label: value }] : rows;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [backend, backendOf(backend), value],
  );
  return (
    <PillSelect
      kind="c-model-sel"
      ariaLabel={PILL_ARIA.model}
      group={GROUP_LABELS.model}
      value={value}
      options={options}
      onChange={onChange}
      disabled={disabled}
      loading={loading}
    />
  );
}
