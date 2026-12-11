// The status bar's Tokens chip, bottom left just before the System (process
// monitor) chip:
// how much of each harness's plan is left, so a limit is not a surprise that
// stops a chat halfway (Akshil: "call it token instead of usage", then
// "token → tokens … have it before process monitor").
//
// THE CHIP IS A WORD AND A LINE, NO FIGURE (Akshil: "don't show percentage
// instead like we do in download we show a bar on top"): "Tokens", with the
// shown harness's short window (Claude's session) as the status chips' own
// progress line along its top — grey, red-orange from 80% and red when spent
// ("instead of accent color … normal white/grey, and when it is near limit we
// change color") — and a dot only for the long windows — yellow
// from 90% of a week or a month, red once one is spent — over EVERY harness,
// so a nearly spent week on a tab that is not open still shows.
//
// ONE TAB PER HARNESS, ONLY WHEN THERE ARE TWO OR MORE (Akshil: "a tabbar
// thing if there are multiple and remember last selected"): the switched-on
// harnesses that have limits to show (agent_usage.py), in the Templates
// page's segmented control (`templates-seg`), a dot on a tab whose long
// window is close to spent. The pick is remembered (`USAGE_TAB_KEY`); one no
// longer listed falls back to the default harness.
//
// NOTHING WITHOUT A PLAN: no harness with limits, no chip — and nothing
// before the first answer either (SystemDock's rule: an idle chip painted
// while loading would vanish again for exactly those setups).
//
// Hover previews, click pins (`lib/statusChip.ts`), like every other chip.
// SPLIT INTO A PURE VIEW (`UsageCardView`) AND A STATEFUL WRAPPER, the split
// SystemDock and ModelsDock use, so a test renders the view with a payload.
import { useStatusChip, type StatusChipState } from "@platform/lib/statusChip";
import StatusChip from "@platform/ui/StatusChip";
import { RefreshCw } from "lucide-react";
import { useState, type KeyboardEvent } from "react";
import {
  anyLongDot,
  levelOf,
  lineLimit,
  longWindowDot,
  pickHarness,
  readUsageTab,
  resetText,
  spendText,
  updatedText,
  usedText,
  useAgentUsage,
  useNowWhile,
  writeUsageTab,
  type AgentUsage,
} from "@shell/usage-lib";

export function UsageCardView({
  data,
  tab = null,
  onTab,
  collapsed,
  onToggle,
  pinned = false,
  hostProps,
  onRefresh,
  refreshing = false,
  nowMs = Date.now(),
}: {
  data: AgentUsage | null;
  /** The remembered tab's harness id, if any. */
  tab?: string | null;
  onTab?: (id: string) => void;
  collapsed: boolean;
  onToggle: () => void;
  pinned?: boolean;
  hostProps?: StatusChipState["hostProps"];
  onRefresh?: (harness: string) => void;
  refreshing?: boolean;
  nowMs?: number;
}) {
  const shown = data ? pickHarness(data.harnesses, tab, data.default) : null;
  if (!data || !shown) return null;
  const line = shown.state === "ok" ? lineLimit(shown.limits) : null;
  const dot = anyLongDot(data.harnesses);
  const reset = line ? resetText(line.resets_at, nowMs) : "";
  const lineLevel = line ? levelOf(line.percent) : "ok";
  const tabs = data.harnesses.length > 1;
  const tabId = (id: string) => `usage-tab-${id}`;
  // Arrow keys move between tabs (and select, as a tablist's tabs do); only
  // the selected tab sits in the Tab order.
  const onTabKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight" && e.key !== "Home" && e.key !== "End") return;
    e.preventDefault();
    const list = data.harnesses;
    const at = list.findIndex((h) => h.id === shown.id);
    const next =
      e.key === "Home" ? 0
      : e.key === "End" ? list.length - 1
      : (at + (e.key === "ArrowRight" ? 1 : -1) + list.length) % list.length;
    onTab?.(list[next].id);
    const btn = e.currentTarget.querySelector<HTMLButtonElement>(`#${tabId(list[next].id)}`);
    btn?.focus();
  };
  return (
    <div className={`dl-host usage-chip is-line-${lineLevel}`} {...hostProps}>
      <StatusChip
        label="Tokens"
        tone={dot === "none" ? "idle" : "on"}
        progress={line ? Math.min(1, Math.max(0, line.percent / 100)) : undefined}
        open={!collapsed}
        pinned={pinned}
        title={collapsed ? "Show your plan limits" : "Hide"}
        ariaLabel={
          line
            ? `${shown.label} plan: ${line.label}, ${usedText(line.percent)}${reset ? `, ${reset}` : ""}`
            : `${shown.label} plan limits`
        }
        onClick={onToggle}
        dot={dot}
      />
      {!collapsed && (
        <div className="dl-panel sys-panel usage-panel">
          {tabs && (
            <div className="usage-tabs">
              <div className="templates-seg" role="tablist" aria-label="Harness" onKeyDown={onTabKey}>
                {data.harnesses.map((h) => {
                  const hd = longWindowDot(h.limits);
                  return (
                    <button
                      key={h.id}
                      id={tabId(h.id)}
                      type="button"
                      role="tab"
                      aria-selected={h.id === shown.id}
                      aria-controls="usage-tabpanel"
                      tabIndex={h.id === shown.id ? 0 : -1}
                      className={"templates-seg-btn usage-tab" + (h.id === shown.id ? " active" : "")}
                      onClick={() => onTab?.(h.id)}
                    >
                      {h.label}
                      {hd !== "none" && <span className={`sc-dot is-${hd}`} aria-label="Near its limit" />}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          <div
            className="dl-section"
            {...(tabs
              ? { id: "usage-tabpanel", role: "tabpanel", "aria-labelledby": tabId(shown.id) }
              : {})}
          >
            {!tabs && <div className="dl-section-head">{shown.label} plan</div>}
            {shown.account && (
              <div className="usage-account">
                {shown.account.name && <span className="usage-account-name">{shown.account.name}</span>}
                {shown.account.email && <span className="usage-account-email">{shown.account.email}</span>}
              </div>
            )}
            {shown.limits.length === 0 && (
              <div className="dl-panel-empty">{shown.error || "No limits reported for this plan."}</div>
            )}
            {shown.limits.length > 0 && (
              <ul className="usage-rows" aria-label="Plan limits">
                {shown.limits.map((l) => {
                  const lv = levelOf(l.percent);
                  return (
                    <li key={l.key} className={`usage-row is-${lv}`}>
                      <div className="usage-row-head">
                        <span className="usage-name">{l.label}</span>
                        <span className="usage-pct">{usedText(l.percent)}</span>
                      </div>
                      <div
                        className="usage-bar"
                        role="meter"
                        aria-label={l.label}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={Math.min(100, Math.round(l.percent))}
                      >
                        <span className="usage-bar-fill" style={{ width: `${Math.min(100, l.percent)}%` }} />
                      </div>
                      {resetText(l.resets_at, nowMs) && (
                        <div className="usage-reset">{resetText(l.resets_at, nowMs)}</div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            {shown.spend && (
              <div className="usage-spend">
                <span className="usage-name">Extra usage</span>
                <span className="usage-pct">{spendText(shown.spend)}</span>
              </div>
            )}
          </div>
          <div className="sys-foot usage-foot">
            <span className={"usage-updated" + (shown.stale ? " is-stale" : "")}>
              {[updatedText(shown.fetched_at, nowMs), shown.stale ? shown.error : ""].filter(Boolean).join(" · ")}
            </span>
            {onRefresh && (
              <button
                type="button"
                className={"usage-refresh" + (refreshing ? " is-busy" : "")}
                onClick={() => onRefresh(shown.id)}
                disabled={refreshing}
                title={refreshing ? "Refreshing…" : "Refresh"}
                aria-label={refreshing ? "Refreshing" : "Refresh"}
              >
                <RefreshCw size={12} aria-hidden />
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default function UsageDock() {
  const chip = useStatusChip("usage");
  const { data, refresh, busy } = useAgentUsage(chip.open);
  const nowMs = useNowWhile(chip.open);
  const [tab, setTab] = useState<string | null>(readUsageTab);
  return (
    <UsageCardView
      data={data}
      tab={tab}
      onTab={(id) => {
        setTab(id);
        writeUsageTab(id);
      }}
      collapsed={!chip.open}
      onToggle={chip.toggle}
      pinned={chip.pinned}
      hostProps={chip.hostProps}
      onRefresh={(id) => void refresh(id)}
      refreshing={busy}
      nowMs={nowMs}
    />
  );
}
