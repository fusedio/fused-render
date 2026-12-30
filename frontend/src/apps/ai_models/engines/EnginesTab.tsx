// The Engines tab of /ai-models: which local-model backend serves each
// capability. Master/detail: capabilities (plus idle unload) in a left nav, the
// chosen one's engine cards and downloaded models on the right.
//
// The sentences live in `@apps/ai_models/lib/engines`, driven by `engines.test.ts`.
import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import {
  getPrefs,
  putAiIdleUnloadMinutes,
  putEngineForCapability,
  putEngineForModel,
} from "@platform/lib/api";
import type { CapabilityEngine, ModelEngine, Prefs } from "@platform/lib/api";
import { ErrorBanner } from "@platform/ui/ErrorBanner";
import { SkeletonLines } from "@platform/ui/Skeleton";
import EngineSelect from "@apps/ai_models/engines/EngineSelect";
import {
  capabilityLabel,
  engineOptions,
  ignoredWarning,
  modelsOnOtherEngine,
  parseAiIdleMinutes,
  strandedSelection,
  switchOutcome,
} from "@apps/ai_models/lib/engines";

const IDLE_TAB = "idle";

/** One capability's engines as a radio group of cards. */
function CapabilityEnginePane({
  row,
  models,
  auto,
  labelId,
  onChange,
  onSwitched,
}: {
  row: CapabilityEngine;
  models: ModelEngine[];
  auto: string;
  labelId: string;
  onChange: (p: Prefs) => void;
  /** A switch that changed something the rest of the page is showing. */
  onSwitched: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [changed, setChanged] = useState<"switched" | "unloaded" | null>(null);
  const warning = ignoredWarning(row, auto);
  const stranded = strandedSelection(row, auto);
  const options = engineOptions(auto, row.choices, stranded, row.strandedLabel);
  const nowLabel = row.effectiveShortLabel ?? row.effectiveLabel ?? row.effective;

  const choose = async (code: string) => {
    if (busy || code === row.selected) return;
    setBusy(true);
    setError(null);
    try {
      const next = await putEngineForCapability(row.capability, code);
      // `row` is the row the PUT replaced: the baseline `switchOutcome`
      // measures "did anything move" against.
      const outcome = switchOutcome(row, code, auto, next);
      onChange(next);
      setChanged(outcome);
      // The Local tab stays mounted behind this one with a listing fetched
      // under the old preference, so a switch that moved something refreshes it.
      if (outcome) onSwitched();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="am-engine-pane">
      <fieldset className="am-engine-choices" role="radiogroup" aria-labelledby={labelId} disabled={busy}>
        {options.map((o) => {
          const checked = o.code === row.selected;
          return (
            <label
              key={o.code}
              className={`am-engine-card${checked ? " checked" : ""}${o.disabled ? " disabled" : ""}`}
            >
              <input
                type="radio"
                className="am-engine-radio-input"
                name={`engine-${row.capability}`}
                value={o.code}
                checked={checked}
                disabled={o.disabled}
                onChange={() => choose(o.code)}
              />
              <span className="am-engine-ring" aria-hidden="true" />
              <span className="am-engine-card-label">{o.label}</span>
              {o.code === auto && checked && row.effective ? (
                <span className="am-engine-now">now: {nowLabel}</span>
              ) : (
                <span />
              )}
              {o.description && <span className="am-engine-card-desc">{o.description}</span>}
            </label>
          );
        })}
      </fieldset>
      {warning && <div className="am-engine-warning">{warning}</div>}
      {changed && (
        <div className="am-engine-muted">
          {changed === "unloaded" ? "Switched. Loaded model unloaded." : "Switched."}
        </div>
      )}
      {error && <ErrorBanner>{error}</ErrorBanner>}
      {models.length > 0 && (
        <>
          <h3 className="am-engine-heading">Downloaded models</h3>
          <div className="am-engine-models">
            {models.map((m) => (
              <ModelEngineRow
                key={m.id}
                row={m}
                capabilityEffective={row.effective}
                auto={auto}
                onChange={onChange}
                onSwitched={onSwitched}
              />
            ))}
          </div>
        </>
      )}
    </div>
  );
}

// One downloaded model's own engine pin (D1456). A pin outranks the
// capability's choice when its runner can run here, and is ignored with the
// reason when it cannot.
function ModelEngineRow({
  row,
  capabilityEffective,
  auto,
  onChange,
  onSwitched,
}: {
  row: ModelEngine;
  capabilityEffective: string | null;
  auto: string;
  onChange: (p: Prefs) => void;
  onSwitched: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const warning = ignoredWarning(row, auto);
  const stranded = strandedSelection(row, auto);
  const labelId = `engine-model-${row.id}-label`;

  const choose = async (code: string) => {
    if (busy || code === row.selected) return;
    setBusy(true);
    setError(null);
    try {
      const next = await putEngineForModel(row.id, code);
      onChange(next);
      onSwitched();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="am-engine-model">
      <div style={{ minWidth: 0 }}>
        <div id={labelId} className="am-engine-model-id" title={row.id}>
          {row.id}
        </div>
        {warning ? (
          <div className="am-engine-warning">{warning}</div>
        ) : (
          row.effective !== capabilityEffective && (
            <div className="am-engine-muted">
              Runs on {row.effectiveShortLabel ?? row.effectiveLabel ?? row.effective}
            </div>
          )
        )}
      </div>
      <EngineSelect
        labelId={labelId}
        auto={auto}
        selected={row.selected}
        choices={row.choices}
        stranded={stranded}
        strandedLabel={row.strandedLabel}
        disabled={busy}
        onChange={choose}
      />
      {error && (
        <div className="am-engine-model-error">
          <ErrorBanner>{error}</ErrorBanner>
        </div>
      )}
    </div>
  );
}

// The idle-unload window (SPEC AI-13): a resident local model unused for a
// while gives its memory back. A global number, not per capability.
//
// An env override locks the field (same treatment as the call log's retention
// window in Preferences.tsx): the number shown is still the STORED choice, and
// the muted line names what is forcing the effective value.
function AiIdleWindowPane({
  prefs,
  labelId,
  onChange,
}: {
  prefs: Prefs;
  labelId: string;
  onChange: (p: Prefs) => void;
}) {
  const idle = prefs.ai_idle;
  const locked = idle.forced_by !== null;
  // Local text, not `idle.minutes` directly: a bare number input has to let
  // you clear the field and type a new one without every keystroke racing a
  // PUT, so the value commits on blur/Enter and this only resyncs from the
  // server after a commit actually lands (see the effect below).
  const [value, setValue] = useState(String(idle.minutes));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setValue(String(idle.minutes));
  }, [idle.minutes]);

  const commit = async () => {
    // `parseAiIdleMinutes` is what stands between an empty/whitespace field
    // (the ordinary intermediate state of editing a number input) and a
    // silent PUT of `0` — `Number("")` is `0`, and this input has no other
    // guard against it. `null` covers that case and every other invalid one
    // the same way: snap back to the stored value rather than guess.
    const parsed = parseAiIdleMinutes(value);
    if (parsed === null) {
      setValue(String(idle.minutes));
      return;
    }
    if (parsed === idle.minutes) return;
    setBusy(true);
    setError(null);
    try {
      onChange(await putAiIdleUnloadMinutes(parsed));
    } catch (e) {
      setError((e as Error).message);
      setValue(String(idle.minutes));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="am-engine-idle">
      <div className="am-engine-idle-field">
        <input
          id="ai-idle-minutes"
          type="number"
          min={0}
          max={1440}
          className="field-control am-engine-select"
          aria-labelledby={labelId}
          value={value}
          disabled={busy || locked}
          onChange={(e) => setValue(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          }}
        />
        <span className="am-engine-muted">
          {idle.effective_minutes === 0
            ? "Never unloads on its own."
            : `Unloads an idle model after ${idle.effective_minutes} min.`}
        </span>
      </div>
      <p className="am-engine-muted" style={{ margin: 0 }}>
        Minutes before an unused model is unloaded. 0 = never.
      </p>
      {locked && (
        <p className="am-engine-muted" style={{ margin: 0 }}>
          Locked by <code>FUSED_RENDER_AI_IDLE_MINUTES={idle.forced_by}</code> for this process;
          the value above applies once the variable is removed.
        </p>
      )}
      {error && <ErrorBanner>{error}</ErrorBanner>}
    </div>
  );
}

const tabId = (key: string) => `engines-tab-${key}`;
const panelId = (key: string) => `engines-panel-${key}`;

/** The tab's whole content, over its own copy of prefs.
 *
 *  It fetches `/api/prefs` itself: this is the only thing on /ai-models that
 *  reads a preference, and the tab is not mounted until it is selected.
 */
export default function EnginesTab({ onSwitched }: { onSwitched: () => void }) {
  const [prefs, setPrefs] = useState<Prefs | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Local state on purpose: the selection is not written to the URL.
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  useEffect(() => {
    let alive = true;
    getPrefs()
      .then((p) => alive && setPrefs(p))
      .catch((e) => alive && setError((e as Error).message));
    return () => {
      alive = false;
    };
  }, []);

  if (!prefs) {
    return (
      <div className="am-engines-status">
        {error && <ErrorBanner>{error}</ErrorBanner>}
        {!error && <SkeletonLines rows={3} label="Loading engines" />}
      </div>
    );
  }

  const capabilities = prefs.engines.capabilities;
  const allModels = prefs.engines.models ?? [];
  const keys = [...capabilities.map((c) => c.capability), IDLE_TAB];
  const active = selectedKey !== null && keys.includes(selectedKey) ? selectedKey : keys[0];
  const row = capabilities.find((c) => c.capability === active);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const at = keys.indexOf(active);
    let next = -1;
    if (e.key === "ArrowDown") next = (at + 1) % keys.length;
    else if (e.key === "ArrowUp") next = (at - 1 + keys.length) % keys.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = keys.length - 1;
    if (next < 0) return;
    e.preventDefault();
    setSelectedKey(keys[next]);
    tabRefs.current[keys[next]]?.focus();
  };

  const tab = (key: string, name: string, sub: React.ReactNode) => (
    <button
      key={key}
      ref={(el) => {
        tabRefs.current[key] = el;
      }}
      type="button"
      role="tab"
      id={tabId(key)}
      className="am-engine-tab"
      aria-selected={active === key}
      aria-controls={panelId(key)}
      tabIndex={active === key ? 0 : -1}
      onClick={() => setSelectedKey(key)}
    >
      <span className="am-engine-tab-name">{name}</span>
      <span className="am-engine-tab-sub">{sub}</span>
    </button>
  );

  return (
    <div className="am-engines">
      <div
        className="am-engine-nav"
        role="tablist"
        aria-orientation="vertical"
        aria-label="Engines"
        onKeyDown={onKeyDown}
      >
        {capabilities.map((c) => {
          const other = modelsOnOtherEngine(c, allModels);
          return tab(
            c.capability,
            capabilityLabel(c.capability),
            <>
              {c.effectiveShortLabel ?? c.effectiveLabel ?? "Not available here"}
              {other > 0 && (
                <span className="am-engine-tab-warn"> · {other} on another engine</span>
              )}
            </>,
          );
        })}
        <div className="am-engine-nav-sep" role="separator" />
        {tab(
          IDLE_TAB,
          "Idle unload",
          prefs.ai_idle.effective_minutes === 0
            ? "Never"
            : `After ${prefs.ai_idle.effective_minutes} min`,
        )}
      </div>
      <div role="tabpanel" id={panelId(active)} aria-labelledby={tabId(active)}>
        {row ? (
          <CapabilityEnginePane
            key={row.capability}
            row={row}
            models={allModels.filter((m) => m.capability === row.capability)}
            auto={prefs.engines.auto}
            labelId={tabId(row.capability)}
            onChange={setPrefs}
            onSwitched={onSwitched}
          />
        ) : (
          <AiIdleWindowPane prefs={prefs} labelId={tabId(IDLE_TAB)} onChange={setPrefs} />
        )}
      </div>
    </div>
  );
}
