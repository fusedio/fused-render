// The status bar's Usage chip: how much of the Claude plan is left, so the
// limit is not a surprise that stops a chat halfway.
//
// THE CHIP NAMES THE TIGHTEST WINDOW ("Usage 84%") — the one closest to
// stopping you, whichever it is — with an amber dot from 80% used and a red one
// once a window is spent. The popup lists every window the plan has (the
// session, the week, each model's weekly allowance) with its own bar and reset
// time, in Claude Code's own `/usage` headings, plus the paid extra usage
// when the plan has it.
//
// NOTHING WITHOUT A PLAN: an API-key setup has no windows to measure, so the
// chip is not drawn at all rather than sitting there as a dead "Usage" — and
// nothing before the first answer either (SystemDock's rule: an idle chip
// painted while loading would vanish again for exactly those setups).
//
// QUIET BELOW 80%: the label is muted like an idle twin until a window is
// close to spent, so the bar only draws the eye when there is a reason to.
//
// Hover previews, click pins (`lib/statusChip.ts`), like every other chip.
// SPLIT INTO A PURE VIEW (`UsageCardView`) AND A STATEFUL WRAPPER, the split
// SystemDock and ModelsDock use, so a test renders the view with a payload.
import { useStatusChip, type StatusChipState } from "@platform/lib/statusChip";
import StatusChip from "@platform/ui/StatusChip";
import {
  levelOf,
  resetText,
  spendText,
  tightest,
  updatedText,
  usageChipLabel,
  usedText,
  useClaudeUsage,
  useNowWhile,
  type ClaudeUsage,
} from "@shell/usage-lib";

export function UsageCardView({
  data,
  collapsed,
  onToggle,
  pinned = false,
  hostProps,
  onRefresh,
  refreshing = false,
  nowMs = Date.now(),
}: {
  data: ClaudeUsage | null;
  collapsed: boolean;
  onToggle: () => void;
  pinned?: boolean;
  hostProps?: StatusChipState["hostProps"];
  onRefresh?: () => void;
  refreshing?: boolean;
  nowMs?: number;
}) {
  if (!data || data.state === "signed_out") return null;
  const label = usageChipLabel(data);
  const top = data?.state === "ok" ? tightest(data.limits) : null;
  const level = top ? levelOf(top.percent) : "ok";
  const dot = level === "ok" ? "none" : level;
  const reset = top ? resetText(top.resets_at, nowMs) : "";
  return (
    <div className="dl-host usage-chip" {...hostProps}>
      <StatusChip
        label={label}
        tone={level === "ok" ? "idle" : "on"}
        open={!collapsed}
        pinned={pinned}
        title={collapsed ? "Show your Claude plan limits" : "Hide"}
        ariaLabel={
          top ? `Claude usage: ${top.label}, ${usedText(top.percent)}${reset ? `, ${reset}` : ""}` : "Claude usage"
        }
        onClick={onToggle}
        dot={dot}
      />
      {!collapsed && (
        <div className="dl-panel sys-panel usage-panel">
          <div className="dl-section">
            <div className="dl-section-head">Claude plan usage</div>
            {data.account && (
              <div className="usage-account">
                {data.account.name && <span className="usage-account-name">{data.account.name}</span>}
                {data.account.email && <span className="usage-account-email">{data.account.email}</span>}
              </div>
            )}
            {data.limits.length === 0 && (
              <div className="dl-panel-empty">{data.error || "No limits reported for this plan."}</div>
            )}
            {data.limits.length > 0 && (
              <ul className="usage-rows" aria-label="Plan limits">
                {data.limits.map((l) => {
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
            {data.spend && (
              <div className="usage-spend">
                <span className="usage-name">Extra usage</span>
                <span className="usage-pct">{spendText(data.spend)}</span>
              </div>
            )}
          </div>
          <div className="sys-foot usage-foot">
            <span className={"usage-updated" + (data.stale ? " is-stale" : "")}>
              {[updatedText(data.fetched_at, nowMs), data.stale ? data.error : ""].filter(Boolean).join(" · ")}
            </span>
            {onRefresh && (
              <button type="button" className="sys-link" onClick={onRefresh} disabled={refreshing}>
                {refreshing ? "Refreshing…" : "Refresh"}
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
  const { data, refresh, busy } = useClaudeUsage(chip.open);
  const nowMs = useNowWhile(chip.open);
  return (
    <UsageCardView
      data={data}
      collapsed={!chip.open}
      onToggle={chip.toggle}
      pinned={chip.pinned}
      hostProps={chip.hostProps}
      onRefresh={() => void refresh()}
      refreshing={busy}
      nowMs={nowMs}
    />
  );
}
