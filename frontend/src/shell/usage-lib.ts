// EVERY HARNESS'S PLAN LIMITS, for the status bar's Tokens chip
// (shell/UsageDock.tsx) — the wire shape of `GET /api/agent-usage`
// (fused_render/agent_usage.py) and the words the chip and its popup say about
// it, kept pure where they can be.
import { useCallback, useEffect, useRef, useState } from "react";
import { getJson } from "@platform/lib/api";
import { clockText } from "@apps/claude/protocol/quota";
import { usePolled } from "@shell/monitor/usePolled";

export interface UsageLimit {
  key: string;
  /** Claude Code's own `/usage` heading: "Current session", "Current week (all models)". */
  label: string;
  /** "short" (hours — the chip's top line) or "long" (a week or a month —
   *  the chip's dot). */
  window: "short" | "long";
  /** Percent USED, 0–100 (can pass 100 on a plan that allows overage). */
  percent: number;
  /** Epoch seconds the window reopens; null when the server did not say. */
  resets_at: number | null;
  severity: string;
}

export interface UsageSpend {
  used: number;
  limit: number | null;
  currency: string;
}

export interface UsageAccount {
  name: string | null;
  email: string | null;
  org: string | null;
}

export interface HarnessUsage {
  /** The harness's id (`claude`, `copilot`, `codex`) and its label. */
  id: string;
  label: string;
  state: "ok" | "error";
  limits: UsageLimit[];
  spend: UsageSpend | null;
  fetched_at: number | null;
  now: number;
  /** Who is signed in, as the harness itself records it. */
  account?: UsageAccount | null;
  /** The newest read failed; these are the last good numbers. */
  stale?: boolean;
  error?: string | null;
}

export interface AgentUsage {
  /** Switched-on harnesses with limits to show, in the app's harness order. */
  harnesses: HarnessUsage[];
  /** The default harness's id. */
  default: string;
  now: number;
}

/** `harness` names the one a forced read is for (the open tab's Refresh). */
export function getAgentUsage(force = false, harness?: string): Promise<AgentUsage> {
  const q = force ? `?force=1${harness ? `&harness=${encodeURIComponent(harness)}` : ""}` : "";
  return getJson<AgentUsage>(`/api/agent-usage${q}`);
}

/** From here the chip's dot turns amber. */
export const WARN_PCT = 80;
/** The window is spent. */
export const FULL_PCT = 100;

export type UsageLevel = "ok" | "warn" | "bad";

export function levelOf(pct: number): UsageLevel {
  // On the ROUNDED figure, the one the reader sees: "100%" is never amber.
  pct = Math.round(pct);
  if (pct >= FULL_PCT) return "bad";
  if (pct >= WARN_PCT) return "warn";
  return "ok";
}

/** The chip's top line: the harness's short window (Claude's five-hour
 *  session), else — a harness with only monthly allowances — its first one. */
export function lineLimit(limits: readonly UsageLimit[]): UsageLimit | null {
  return limits.find((l) => l.window === "short") ?? limits[0] ?? null;
}

/** From here a weekly window paints the chip's dot yellow; spent paints it red. */
export const LONG_WARN_PCT = 90;

/**
 * THE CHIP'S DOT speaks only for the LONG windows — the week, and each model's
 * week (Akshil: "a yellow dot or red dot if weekly or fable limit is above 90%
 * or we hit it"). The session needs no dot: its own line is on the chip.
 */
export function longWindowDot(limits: readonly UsageLimit[]): "none" | "warn" | "bad" {
  let worst = 0;
  for (const l of limits) if (l.window !== "short") worst = Math.max(worst, Math.round(l.percent));
  if (worst >= FULL_PCT) return "bad";
  if (worst >= LONG_WARN_PCT) return "warn";
  return "none";
}

/** The chip's dot over every harness: the worst of theirs, so a week nearly
 *  spent on a tab that is not open still shows. */
export function anyLongDot(harnesses: readonly HarnessUsage[]): "none" | "warn" | "bad" {
  const dots = harnesses.map((h) => longWindowDot(h.limits));
  if (dots.includes("bad")) return "bad";
  if (dots.includes("warn")) return "warn";
  return "none";
}

/** Where the popup's last picked tab is remembered. */
export const USAGE_TAB_KEY = "fused-render:usage-tab";

export function readUsageTab(): string | null {
  try {
    return localStorage.getItem(USAGE_TAB_KEY);
  } catch {
    return null;
  }
}

export function writeUsageTab(id: string): void {
  try {
    localStorage.setItem(USAGE_TAB_KEY, id);
  } catch {
    // Private mode / blocked storage: the pick lasts this page only.
  }
}

/** The tab to show: the remembered one while it is still listed, else the
 *  default harness, else the first. */
export function pickHarness(
  harnesses: readonly HarnessUsage[],
  remembered: string | null,
  fallback: string,
): HarnessUsage | null {
  return (
    harnesses.find((h) => h.id === remembered) ??
    harnesses.find((h) => h.id === fallback) ??
    harnesses[0] ??
    null
  );
}

/** "Resets 4:00pm" / "Resets Mon 2:00am" — "" when the server named no time,
 *  or named one already past (the numbers beside it are from before it). */
export function resetText(epochS: number | null, nowMs: number): string {
  return epochS && epochS * 1000 > nowMs ? `Resets ${clockText(epochS, nowMs)}` : "";
}

/** "84% used" — rounded, never "100.0%". */
export function usedText(pct: number): string {
  return `${Math.round(pct)}% used`;
}

/** "Updated just now" / "Updated 4m ago" / "Updated 2h ago". */
export function updatedText(fetchedAtS: number | null, nowMs: number): string {
  if (!fetchedAtS) return "";
  const secs = Math.max(0, nowMs / 1000 - fetchedAtS);
  if (secs < 60) return "Updated just now";
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `Updated ${mins}m ago`;
  return `Updated ${Math.floor(mins / 60)}h ago`;
}

/** "$3.20 of $50.00" / "$3.20". */
export function spendText(s: UsageSpend): string {
  const fmt = (n: number) => {
    try {
      return new Intl.NumberFormat(undefined, {
        style: "currency",
        currency: s.currency,
        currencyDisplay: "narrowSymbol",
      }).format(n);
    } catch {
      return `${n.toFixed(2)} ${s.currency}`;
    }
  };
  return s.limit ? `${fmt(s.used)} of ${fmt(s.limit)}` : fmt(s.used);
}

/** How often the closed chip asks again. The server answers from its own
 *  five-minute hold in between, so the usage endpoint — which throttles hard —
 *  is asked at most once per hold however many pages are open. */
export const USAGE_POLL_MS = 10 * 60_000;

/**
 * The chip's reads, kept FEW on purpose (the endpoint throttles): on mount,
 * every `USAGE_POLL_MS` while the page is visible, and on opening the popup —
 * all answered from the server's hold when it is fresh. `refresh()` is the
 * popup's Refresh: past the hold, but never more than once a minute and never
 * through the endpoint's backoff; `busy` is true while it is out.
 */
export function useAgentUsage(open: boolean) {
  const [data, setData] = useState<AgentUsage | null>(null);
  const [busy, setBusy] = useState(false);
  const live = useRef(true);
  // Each read is numbered; an answer lands only if no later read has landed
  // first — a slow poll must not roll a Refresh's fresh numbers back.
  const sent = useRef(0);
  const landed = useRef(0);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const load = useCallback(async (force = false, harness?: string) => {
    const mine = ++sent.current;
    try {
      const d = await getAgentUsage(force, harness);
      if (!live.current || mine < landed.current) return;
      landed.current = mine;
      setData(d);
    } catch {
      // The server itself was unreachable: keep whatever is showing.
    }
  }, []);
  usePolled(() => load(), USAGE_POLL_MS);
  useEffect(() => {
    if (open) void load();
  }, [open, load]);
  // `usePolled` skips its first tick in a hidden tab and does not catch up on
  // return, so a page opened in the background would show no chip for ten
  // minutes: read once on becoming visible while nothing is held yet.
  const hasData = data !== null;
  useEffect(() => {
    if (hasData) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [hasData, load]);
  const refresh = useCallback(async (harness?: string) => {
    setBusy(true);
    try {
      await load(true, harness);
    } finally {
      if (live.current) setBusy(false);
    }
  }, [load]);
  return { data, refresh, busy };
}

/** `Date.now()`, again every `ms` while `on` — the popup's "Updated 2m ago"
 *  and reset times must not freeze while it stays open. */
export function useNowWhile(on: boolean, ms = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [on, ms]);
  return now;
}
